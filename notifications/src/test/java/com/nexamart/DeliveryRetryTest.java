package com.nexamart;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.any;
import static org.mockito.ArgumentMatchers.anyDouble;
import static org.mockito.ArgumentMatchers.anyLong;
import static org.mockito.ArgumentMatchers.anyString;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.doThrow;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.never;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.when;

import com.fasterxml.jackson.databind.ObjectMapper;
import jakarta.mail.Message;
import jakarta.mail.Session;
import jakarta.mail.internet.InternetAddress;
import jakarta.mail.internet.MimeMessage;
import java.time.Clock;
import java.time.Duration;
import java.time.Instant;
import java.time.ZoneOffset;
import java.util.Collections;
import java.util.Locale;
import java.util.Properties;
import java.util.Set;
import java.util.UUID;
import org.junit.jupiter.api.BeforeEach;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.ArgumentCaptor;
import org.springframework.data.redis.core.HashOperations;
import org.springframework.data.redis.core.ListOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ValueOperations;
import org.springframework.data.redis.core.ZSetOperations;
import org.springframework.mail.javamail.JavaMailSender;

class DeliveryRetryTest {
    private static final Instant NOW = Instant.parse("2026-01-01T00:00:00Z");
    private static final long NOW_MS = NOW.toEpochMilli();

    private StringRedisTemplate redis;
    private ListOperations<String, String> lists;
    private ZSetOperations<String, String> zsets;
    private HashOperations<String, Object, Object> hashes;
    private ValueOperations<String, String> values;
    private JavaMailSender mail;
    private ObjectMapper json;
    private Clock clock;
    private Delivery delivery;

    @BeforeEach
    @SuppressWarnings("unchecked")
    void setUp() {
        redis = mock(StringRedisTemplate.class);
        lists = mock(ListOperations.class);
        zsets = mock(ZSetOperations.class);
        hashes = mock(HashOperations.class);
        values = mock(ValueOperations.class);
        mail = mock(JavaMailSender.class);
        json = new ObjectMapper();
        clock = Clock.fixed(NOW, ZoneOffset.UTC);
        when(redis.opsForList()).thenReturn(lists);
        when(redis.opsForZSet()).thenReturn(zsets);
        when(redis.opsForHash()).thenReturn(hashes);
        when(redis.opsForValue()).thenReturn(values);
        delivery = new Delivery(redis, mail, json, "internal", Delivery.createTemplateEngine(),
                "", "", true, "", "", "", clock);
    }

    @Test
    @SuppressWarnings("unchecked")
    void deliversQueuedNoticeToSandboxWithEscapedTemplate() throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null,
                "order.shipped", "<b>NX-1</b>");
        String raw = json.writeValueAsString(notice);
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(null);
        when(zsets.rangeByScore(Delivery.RETRY, 0.0, (double) NOW_MS, 0, 1))
                .thenReturn(Collections.emptySet());
        when(lists.rightPopAndLeftPush(Delivery.QUEUE, Delivery.PROCESSING)).thenReturn(raw);

        delivery.process();

        ArgumentCaptor<Object> preview = ArgumentCaptor.forClass(Object.class);
        verify(hashes).put(eq("nexamart:sandbox:mail"), eq(notice.id().toString()), preview.capture());
        String html = (String) preview.getValue();
        assertTrue(html.contains("dispatched"));
        assertTrue(html.contains("&lt;b&gt;NX-1&lt;/b&gt;"));
        assertFalse(html.contains("<b>NX-1</b>"));
        verify(lists).remove(Delivery.PROCESSING, 1, raw);
        verify(lists, never()).leftPush(eq(Delivery.FAILED), anyString());
        verify(zsets, never()).add(anyString(), anyString(), anyDouble());
    }

    @ParameterizedTest(name = "attempts={0} waits {1}ms and records attempts={2}")
    @CsvSource({
            "0, 1000, 1",
            "1, 2000, 2",
            "2, 4000, 3"
    })
    void failedDeliverySchedulesDelayedRetryWithExponentialBackoff(int currentAttempts,
                                                                   long expectedDelayMs,
                                                                   int expectedAttempts) throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null,
                "order.placed", "NX-9");
        String payload = json.writeValueAsString(notice);
        String raw = currentAttempts == 0
                ? payload
                : json.writeValueAsString(new Delivery.RetryEnvelope(payload, currentAttempts));
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(raw);
        doThrow(new RuntimeException("smtp unavailable"))
                .when(hashes).put(anyString(), any(), any());

        delivery.process();

        ArgumentCaptor<String> envelopeCaptor = ArgumentCaptor.forClass(String.class);
        verify(zsets).add(eq(Delivery.RETRY), envelopeCaptor.capture(),
                eq((double) (NOW_MS + expectedDelayMs)));
        var envelope = json.readValue(envelopeCaptor.getValue(), Delivery.RetryEnvelope.class);
        assertEquals(expectedAttempts, envelope.attempts());
        assertEquals(payload, envelope.payload());
        verify(lists).remove(Delivery.PROCESSING, 1, raw);
        verify(zsets).remove(Delivery.RETRY, raw);
        verify(lists, never()).leftPush(eq(Delivery.FAILED), anyString());
    }

    @Test
    void exhaustedRetriesMoveOriginalPayloadToFailed() throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null,
                "order.delivered", "NX-42");
        String payload = json.writeValueAsString(notice);
        String raw = json.writeValueAsString(new Delivery.RetryEnvelope(payload, Delivery.MAX_RETRIES));
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(raw);
        doThrow(new RuntimeException("still down"))
                .when(hashes).put(anyString(), any(), any());

        delivery.process();

        verify(lists).leftPush(Delivery.FAILED, payload);
        verify(lists).remove(Delivery.PROCESSING, 1, raw);
        verify(zsets).remove(Delivery.RETRY, raw);
        verify(zsets, never()).add(anyString(), anyString(), anyDouble());
    }

    @Test
    void dueRetryIsClaimedAndProcessedBeforeNewQueueEvents() throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null,
                "order.confirmed", "NX-7");
        String payload = json.writeValueAsString(notice);
        String envelope = json.writeValueAsString(new Delivery.RetryEnvelope(payload, 1));
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(null);
        when(zsets.rangeByScore(Delivery.RETRY, 0.0, (double) NOW_MS, 0, 1))
                .thenReturn(Set.of(envelope));

        delivery.process();

        verify(lists).leftPush(Delivery.PROCESSING, envelope);
        verify(zsets, org.mockito.Mockito.atLeastOnce()).remove(Delivery.RETRY, envelope);
        verify(lists, never()).rightPopAndLeftPush(Delivery.QUEUE, Delivery.PROCESSING);
        verify(lists).remove(Delivery.PROCESSING, 1, envelope);
        ArgumentCaptor<Object> preview = ArgumentCaptor.forClass(Object.class);
        verify(hashes).put(eq("nexamart:sandbox:mail"), eq(notice.id().toString()), preview.capture());
        assertTrue(((String) preview.getValue()).contains("confirmed"));
    }

    @Test
    void doesNothingWhenNoEventOrRetryIsDue() {
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(null);
        when(zsets.rangeByScore(Delivery.RETRY, 0.0, (double) NOW_MS, 0, 1))
                .thenReturn(Collections.emptySet());
        when(lists.rightPopAndLeftPush(Delivery.QUEUE, Delivery.PROCESSING)).thenReturn(null);

        delivery.process();

        verify(hashes, never()).put(anyString(), any(), any());
        verify(lists, never()).leftPush(eq(Delivery.PROCESSING), anyString());
        verify(lists, never()).leftPush(eq(Delivery.FAILED), anyString());
        verify(lists, never()).remove(anyString(), anyLong(), any());
    }

    @Test
    void recoversInFlightNoticeOnRestartBeforeClaimingNewWork() throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null,
                "order.cancelled", "NX-3");
        String raw = json.writeValueAsString(notice);
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(raw);

        delivery.process();

        verify(zsets, never()).rangeByScore(anyString(), anyDouble(), anyDouble(), anyLong(), anyLong());
        verify(lists, never()).rightPopAndLeftPush(anyString(), anyString());
        verify(lists).remove(Delivery.PROCESSING, 1, raw);
        ArgumentCaptor<Object> preview = ArgumentCaptor.forClass(Object.class);
        verify(hashes).put(eq("nexamart:sandbox:mail"), eq(notice.id().toString()), preview.capture());
        assertTrue(((String) preview.getValue()).contains("has been cancelled"));
    }

    @Test
    void malformedInFlightPayloadIsQuarantinedInsteadOfLooping() {
        String raw = "{not-json";
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(raw);

        delivery.process();

        verify(lists).leftPush(Delivery.FAILED, raw);
        verify(lists).remove(Delivery.PROCESSING, 1, raw);
        verify(hashes, never()).put(anyString(), any(), any());
    }

    @Test
    void senderResolutionPrefersConfiguredFromThenUsernameThenSafeDefault() {
        assertEquals("from@nexamart.test", Delivery.resolveSender(" from@nexamart.test ", "user@nexamart.test"));
        assertEquals("user@nexamart.test", Delivery.resolveSender("  ", "user@nexamart.test"));
        assertEquals("no-reply@nexamart.local", Delivery.resolveSender(null, ""));
        assertEquals("no-reply@nexamart.local", Delivery.resolveSender("", null));
    }

    @Test
    void outsideSandboxBlankMailFromStillAttemptsEmailWithDefaultSender() throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null, "welcome", null);
        String raw = json.writeValueAsString(notice);
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(null);
        when(zsets.rangeByScore(Delivery.RETRY, 0.0, (double) NOW_MS, 0, 1))
                .thenReturn(Collections.emptySet());
        when(lists.rightPopAndLeftPush(Delivery.QUEUE, Delivery.PROCESSING)).thenReturn(raw);
        when(redis.hasKey("notice:" + notice.id() + ":email")).thenReturn(false);
        when(mail.createMimeMessage()).thenReturn(new MimeMessage(Session.getInstance(new Properties())));
        Delivery nonSandbox = new Delivery(redis, mail, json, "internal", Delivery.createTemplateEngine(),
                "   ", "", false, "", "", "", clock);

        nonSandbox.process();

        ArgumentCaptor<MimeMessage> sent = ArgumentCaptor.forClass(MimeMessage.class);
        verify(mail).send(sent.capture());
        MimeMessage message = sent.getValue();
        message.saveChanges();
        assertEquals("no-reply@nexamart.local", ((InternetAddress) message.getFrom()[0]).getAddress());
        assertEquals("Welcome to NexaMart", message.getSubject());
        assertEquals("buyer@example.org",
                ((InternetAddress) message.getRecipients(Message.RecipientType.TO)[0]).getAddress());
        assertTrue(message.getContentType().toLowerCase(Locale.ROOT).contains("text/html"));
        assertTrue(String.valueOf(message.getContent()).contains("Your account is ready"));
        verify(values).set("notice:" + notice.id() + ":email", "sent", Duration.ofDays(14));
        verify(lists).remove(Delivery.PROCESSING, 1, raw);
    }

    @Test
    void outsideSandboxBlankMailFromFallsBackToMailUsername() throws Exception {
        var notice = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org", null,
                "order.shipped", "NX-77");
        String raw = json.writeValueAsString(notice);
        when(lists.index(Delivery.PROCESSING, -1)).thenReturn(null);
        when(zsets.rangeByScore(Delivery.RETRY, 0.0, (double) NOW_MS, 0, 1))
                .thenReturn(Collections.emptySet());
        when(lists.rightPopAndLeftPush(Delivery.QUEUE, Delivery.PROCESSING)).thenReturn(raw);
        when(redis.hasKey("notice:" + notice.id() + ":email")).thenReturn(false);
        when(mail.createMimeMessage()).thenReturn(new MimeMessage(Session.getInstance(new Properties())));
        Delivery nonSandbox = new Delivery(redis, mail, json, "internal", Delivery.createTemplateEngine(),
                "", "mailer@nexamart.test", false, "", "", "", clock);

        nonSandbox.process();

        ArgumentCaptor<MimeMessage> sent = ArgumentCaptor.forClass(MimeMessage.class);
        verify(mail).send(sent.capture());
        MimeMessage message = sent.getValue();
        message.saveChanges();
        assertEquals("mailer@nexamart.test", ((InternetAddress) message.getFrom()[0]).getAddress());
        assertTrue(String.valueOf(message.getContent()).contains("dispatched"));
    }
}
