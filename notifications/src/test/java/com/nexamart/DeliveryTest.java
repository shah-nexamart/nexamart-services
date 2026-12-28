package com.nexamart;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotEquals;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.mockito.ArgumentMatchers.eq;
import static org.mockito.Mockito.mock;
import static org.mockito.Mockito.verify;
import static org.mockito.Mockito.verifyNoInteractions;
import static org.mockito.Mockito.when;
import static org.springframework.test.web.servlet.request.MockMvcRequestBuilders.post;
import static org.springframework.test.web.servlet.result.MockMvcResultMatchers.status;

import com.fasterxml.jackson.databind.ObjectMapper;
import java.util.UUID;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.CsvSource;
import org.mockito.ArgumentCaptor;
import org.springframework.data.redis.core.ListOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.http.MediaType;
import org.springframework.test.web.servlet.MockMvc;
import org.springframework.test.web.servlet.setup.MockMvcBuilders;
import org.springframework.web.server.ResponseStatusException;

class DeliveryTest {
    @ParameterizedTest(name = "{0} renders {1}")
    @CsvSource({
            "welcome, Welcome to NexaMart, account is ready",
            "order.placed, Order NX-123 placed, We received your order",
            "order.confirmed, Order NX-123 confirmed, confirmed and is being prepared",
            "order.shipped, Order NX-123 shipped, dispatched",
            "order.delivered, Order NX-123 delivered, has arrived",
            "order.cancelled, Order NX-123 cancelled, has been cancelled"
    })
    void rendersAllEmailTypes(String type, String expectedSubject, String expectedPhrase) {
        var event = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, type, "NX-123");
        String html = Delivery.emailBody(event);

        assertEquals(expectedSubject, Delivery.subject(event));
        assertTrue(html.contains("<!DOCTYPE html>"), "should render a full HTML document");
        assertTrue(html.contains(expectedPhrase), () -> "missing phrase: " + expectedPhrase);
        assertTrue(html.contains("NexaMart"));
        if (!"welcome".equals(type)) {
            assertTrue(html.contains("NX-123"), "order number should appear in order emails");
            assertTrue(html.contains(expectedSubject), "escaped subject should appear in the heading");
        }
    }

    @Test
    void rendersShippingTemplateAsEscapedHtml() {
        var event = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, "order.shipped", "<sample>");
        String html = Delivery.emailBody(event);

        assertTrue(html.contains("&lt;sample&gt;"));
        assertTrue(html.contains("dispatched"));
        assertFalse(html.contains("<sample>"));
    }

    @Test
    void escapesUntrustedMarkupInOrderAndSubject() {
        String attack = "<script>alert('x')</script>";
        var event = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, "order.shipped", attack);
        String html = Delivery.emailBody(event);

        assertFalse(html.contains(attack));
        assertFalse(html.contains("<script>alert"));
        assertTrue(html.contains("&lt;script&gt;alert("));
        assertTrue(html.contains("&lt;/script&gt;"));
        assertTrue(html.contains("dispatched"));
    }

    @Test
    void welcomeTemplateOmitsAbsentOrder() {
        var event = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, "welcome", null);
        String html = Delivery.emailBody(event);

        assertTrue(html.contains("Your account is ready"));
        assertFalse(html.contains("null"));
    }

    @Test
    void orderSubjectFormatIsUnchanged() {
        var shipped = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, "order.shipped", "NX-123");
        var welcome = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, "welcome", null);

        assertEquals("Order NX-123 shipped", Delivery.subject(shipped));
        assertEquals("Welcome to NexaMart", Delivery.subject(welcome));
    }

    @Test
    void unknownOrderTypeUsesGenericUpdateTemplate() {
        var event = new Delivery.Notice(UUID.randomUUID(), "user@example.org", null, "order.unknown", "NX-5");
        String html = Delivery.emailBody(event);

        assertEquals("order-update", Delivery.templateName(event.type()));
        assertTrue(html.contains("Check your order history for details"));
    }

    @Test
    void rejectsUntrustedCall() {
        var redis = mock(StringRedisTemplate.class);
        var delivery = new Delivery(redis, null, null, "internal");

        ResponseStatusException error = assertThrows(ResponseStatusException.class,
                () -> delivery.enqueue("external", null));

        assertEquals(HttpStatus.FORBIDDEN, error.getStatusCode());
        verifyNoInteractions(redis);
    }

    @Test
    void rejectsMissingInternalKeyThroughHttp() throws Exception {
        var redis = mock(StringRedisTemplate.class);
        var delivery = new Delivery(redis, null, new ObjectMapper(), "internal");
        MockMvc mvc = MockMvcBuilders.standaloneSetup(delivery).build();

        mvc.perform(post("/notify")
                        .header("X-Internal-Key", "external")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"email\":\"buyer@example.org\",\"type\":\"welcome\"}"))
                .andExpect(status().isForbidden());
        mvc.perform(post("/notify")
                        .contentType(MediaType.APPLICATION_JSON)
                        .content("{\"email\":\"buyer@example.org\",\"type\":\"welcome\"}"))
                .andExpect(status().isBadRequest());

        verifyNoInteractions(redis);
    }

    @Test
    @SuppressWarnings("unchecked")
    void acceptedCallEnqueuesEventWithFreshId() throws Exception {
        var redis = mock(StringRedisTemplate.class);
        ListOperations<String, String> lists = mock(ListOperations.class);
        when(redis.opsForList()).thenReturn(lists);
        var json = new ObjectMapper();
        var delivery = new Delivery(redis, null, json, "internal");
        var incoming = new Delivery.Notice(UUID.randomUUID(), "buyer@example.org",
                "+8801700000000", "order.shipped", "NX-123");

        delivery.enqueue("internal", incoming);

        ArgumentCaptor<String> payload = ArgumentCaptor.forClass(String.class);
        verify(lists).leftPush(eq(Delivery.QUEUE), payload.capture());
        var stored = json.readValue(payload.getValue(), Delivery.Notice.class);
        assertNotNull(stored.id());
        assertNotEquals(incoming.id(), stored.id());
        assertEquals(incoming.email(), stored.email());
        assertEquals(incoming.phone(), stored.phone());
        assertEquals(incoming.type(), stored.type());
        assertEquals(incoming.order(), stored.order());
    }
}
