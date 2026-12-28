package com.nexamart;

import com.fasterxml.jackson.databind.JsonNode;
import com.fasterxml.jackson.databind.ObjectMapper;
import com.twilio.http.TwilioRestClient;
import com.twilio.rest.api.v2010.account.Message;
import com.twilio.type.PhoneNumber;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import java.time.Clock;
import java.time.Duration;
import java.util.Locale;
import java.util.Set;
import java.util.UUID;
import org.slf4j.Logger;
import org.slf4j.LoggerFactory;
import org.springframework.beans.factory.annotation.Autowired;
import org.springframework.beans.factory.annotation.Qualifier;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.ListOperations;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.data.redis.core.ZSetOperations;
import org.springframework.http.HttpStatus;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.mail.javamail.MimeMessageHelper;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import org.thymeleaf.TemplateEngine;
import org.thymeleaf.context.Context;
import org.thymeleaf.spring6.SpringTemplateEngine;
import org.thymeleaf.templatemode.TemplateMode;
import org.thymeleaf.templateresolver.ClassLoaderTemplateResolver;

@RestController
class Delivery {
    private static final Logger log = LoggerFactory.getLogger(Delivery.class);

    record Notice(UUID id, @NotBlank @Email String email, String phone,
                  @NotBlank @Pattern(regexp="welcome|order[.](placed|confirmed|shipped|delivered|cancelled)") String type,
                  String order) {}
    record RetryEnvelope(String payload, int attempts) {}
    record Claim(Notice notice, String payload, int attempts) {}

    static final String QUEUE="nexamart:events";
    static final String PROCESSING=QUEUE+":inflight";
    static final String RETRY=QUEUE+":retry";
    static final String FAILED=QUEUE+":failed";
    static final int MAX_RETRIES=3;
    static final long RETRY_BASE_DELAY_MS=1000L;
    static final String DEFAULT_FROM="no-reply@nexamart.local";

    @GetMapping("/health")
    String health() {
        redis.hasKey(QUEUE);
        return "ok";
    }
    private final StringRedisTemplate redis;
    private final JavaMailSender mail;
    private final ObjectMapper json;
    private final String key;
    private final TemplateEngine templates;
    private final String mailFrom;
    private final boolean sandbox;
    private final String twilioSid;
    private final String twilioToken;
    private final String twilioFrom;
    private final Clock clock;

    @Autowired
    Delivery(StringRedisTemplate redis, JavaMailSender mail, ObjectMapper json,
             @Value("${INTERNAL_KEY}") String key,
             @Qualifier("emailTemplateEngine") TemplateEngine templates,
             @Value("${MAIL_FROM:}") String mailFrom,
             @Value("${spring.mail.username:}") String mailUsername,
             @Value("${DELIVERY_SANDBOX:false}") boolean sandbox,
             @Value("${TWILIO_ACCOUNT_SID:}") String twilioSid,
             @Value("${TWILIO_AUTH_TOKEN:}") String twilioToken,
             @Value("${TWILIO_FROM:}") String twilioFrom) {
        this(redis, mail, json, key, templates, mailFrom, mailUsername, sandbox,
                twilioSid, twilioToken, twilioFrom, Clock.systemUTC());
    }

    Delivery(StringRedisTemplate redis, JavaMailSender mail, ObjectMapper json, String key,
             TemplateEngine templates, String mailFrom, String mailUsername, boolean sandbox,
             String twilioSid, String twilioToken, String twilioFrom, Clock clock) {
        this.redis=redis;
        this.mail=mail;
        this.json=json;
        this.key=key==null ? "" : key;
        this.templates=templates==null ? defaultTemplateEngine() : templates;
        this.mailFrom=resolveSender(mailFrom, mailUsername);
        this.sandbox=sandbox;
        this.twilioSid=twilioSid==null ? "" : twilioSid;
        this.twilioToken=twilioToken==null ? "" : twilioToken;
        this.twilioFrom=twilioFrom==null ? "" : twilioFrom;
        this.clock=clock==null ? Clock.systemUTC() : clock;
    }

    Delivery(StringRedisTemplate redis, JavaMailSender mail, ObjectMapper json,
             @Value("${INTERNAL_KEY}") String key) {
        this(redis, mail, json, key, defaultTemplateEngine(),
                env("MAIL_FROM"), env("SPRING_MAIL_USERNAME"),
                Boolean.parseBoolean(env("DELIVERY_SANDBOX")),
                env("TWILIO_ACCOUNT_SID"), env("TWILIO_AUTH_TOKEN"), env("TWILIO_FROM"),
                Clock.systemUTC());
    }

    private static String env(String name) {
        String value=System.getenv(name);
        return value==null ? "" : value;
    }

    static String resolveSender(String configuredFrom, String mailUsername) {
        if (configuredFrom!=null && !configuredFrom.isBlank()) return configuredFrom.trim();
        if (mailUsername!=null && !mailUsername.isBlank()) return mailUsername.trim();
        return DEFAULT_FROM;
    }

    static SpringTemplateEngine createTemplateEngine() {
        ClassLoaderTemplateResolver resolver=new ClassLoaderTemplateResolver();
        resolver.setPrefix("templates/email/");
        resolver.setSuffix(".html");
        resolver.setTemplateMode(TemplateMode.HTML);
        resolver.setCharacterEncoding("UTF-8");
        resolver.setCacheable(true);
        SpringTemplateEngine engine=new SpringTemplateEngine();
        engine.setTemplateResolver(resolver);
        return engine;
    }

    private static TemplateEngine defaultTemplateEngine() {
        return DefaultTemplates.ENGINE;
    }

    private static final class DefaultTemplates {
        static final TemplateEngine ENGINE=createTemplateEngine();
    }

    @PostMapping("/notify")
    @ResponseStatus(HttpStatus.ACCEPTED)
    void enqueue(@RequestHeader("X-Internal-Key") String supplied, @Valid @RequestBody Notice notice) throws Exception {
        if (!key.equals(supplied)) throw new ResponseStatusException(HttpStatus.FORBIDDEN);
        Notice event=new Notice(UUID.randomUUID(),notice.email(),notice.phone(),notice.type(),notice.order());
        redis.opsForList().leftPush(QUEUE,json.writeValueAsString(event));
    }

    static String subject(Notice n) {
        if ("welcome".equals(n.type())) return "Welcome to NexaMart";
        return "Order " + n.order() + " " + n.type().substring(6);
    }

    static String templateName(String type) {
        return switch(type==null ? "" : type) {
            case "welcome" -> "welcome";
            case "order.placed" -> "order-placed";
            case "order.confirmed" -> "order-confirmed";
            case "order.shipped" -> "order-shipped";
            case "order.delivered" -> "order-delivered";
            case "order.cancelled" -> "order-cancelled";
            default -> "order-update";
        };
    }

    static String emailBody(Notice n) {
        return render(defaultTemplateEngine(), n);
    }

    String renderBody(Notice n) {
        return render(templates, n);
    }

    private static String render(TemplateEngine engine, Notice n) {
        Context context=new Context(Locale.ENGLISH);
        context.setVariable("subject", subject(n));
        context.setVariable("order", n.order());
        return engine.process(templateName(n.type()), context);
    }

    private void preview(String channel, Notice n, String content) {
        String name = "nexamart:sandbox:"+channel;
        redis.opsForHash().put(name,n.id().toString(),content);
        redis.expire(name,Duration.ofHours(1));
    }

    private void send(Notice n) throws Exception {
        String prefix="notice:"+n.id();
        if (sandbox) {
            preview("mail",n,renderBody(n));
            if (n.type().startsWith("order.") && n.phone()!=null && n.phone().startsWith("+"))
                preview("sms",n,subject(n));
            return;
        }
        if (!Boolean.TRUE.equals(redis.hasKey(prefix+":email"))) {
            var helper=new MimeMessageHelper(mail.createMimeMessage(),"UTF-8");
            helper.setFrom(mailFrom);
            helper.setTo(n.email());
            helper.setSubject(subject(n));
            helper.setText(renderBody(n),true);
            mail.send(helper.getMimeMessage());
            redis.opsForValue().set(prefix+":email","sent",Duration.ofDays(14));
        }
        if (!twilioSid.isBlank() && n.phone()!=null && n.phone().startsWith("+")
                && n.type().startsWith("order.")
                && !Boolean.TRUE.equals(redis.hasKey(prefix+":sms"))) {
            var client=new TwilioRestClient.Builder(twilioSid,twilioToken).build();
            Message.creator(new PhoneNumber(n.phone()),new PhoneNumber(twilioFrom),subject(n)).create(client);
            redis.opsForValue().set(prefix+":sms","sent",Duration.ofDays(14));
        }
        redis.opsForList().leftPush("nexamart:activity",n.type()+" "+n.id());
        redis.opsForList().trim("nexamart:activity",0,99);
    }

    Claim parseClaim(String raw) throws Exception {
        JsonNode node=json.readTree(raw);
        if (node!=null && node.isObject() && node.hasNonNull("payload") && node.has("attempts")) {
            String payload=node.get("payload").asText();
            int attempts=Math.max(0,node.get("attempts").asInt(0));
            return new Claim(json.readValue(payload,Notice.class),payload,attempts);
        }
        return new Claim(json.readValue(raw,Notice.class),raw,0);
    }

    // One worker owns the in-flight list and recovers an interrupted delivery on restart.
    // Retries live in a sorted set scored by due time, so failures never block the queue.
    @Scheduled(fixedDelay=250)
    void process() {
        var lists=redis.opsForList();
        var zsets=redis.opsForZSet();
        String raw=lists.index(PROCESSING,-1);
        if (raw==null) {
            raw=claimDueRetry(lists,zsets);
            if (raw==null) raw=lists.rightPopAndLeftPush(QUEUE,PROCESSING);
            if (raw==null) return;
        }
        Claim claim;
        try {
            claim=parseClaim(raw);
        } catch (Exception malformed) {
            log.warn("Notification payload could not be parsed; moving to failed: {}",malformed.getMessage());
            moveToFailed(lists,zsets,raw,raw);
            return;
        }
        try {
            send(claim.notice());
            lists.remove(PROCESSING,1,raw);
            // Clean up a retry member left behind if a previous worker crashed mid-claim.
            zsets.remove(RETRY,raw);
        } catch (Exception failure) {
            log.warn("Notification {} delivery failed on attempt {}: {}",
                    claim.notice().id(),claim.attempts()+1,failure.getMessage());
            try {
                if (claim.attempts()<MAX_RETRIES) {
                    int nextAttempts=claim.attempts()+1;
                    long delayMs=RETRY_BASE_DELAY_MS << claim.attempts();
                    long dueAt=clock.millis()+delayMs;
                    String envelope=json.writeValueAsString(new RetryEnvelope(claim.payload(),nextAttempts));
                    zsets.add(RETRY,envelope,dueAt);
                    zsets.remove(RETRY,raw);
                    lists.remove(PROCESSING,1,raw);
                } else {
                    moveToFailed(lists,zsets,raw,claim.payload());
                }
            } catch (Exception retryFailure) {
                log.error("Could not schedule retry or record failure for notification {}",
                        claim.notice().id(),retryFailure);
            }
        }
    }

    private String claimDueRetry(ListOperations<String,String> lists, ZSetOperations<String,String> zsets) {
        Set<String> due=zsets.rangeByScore(RETRY,0,clock.millis(),0,1);
        if (due==null || due.isEmpty()) return null;
        String member=due.iterator().next();
        if (member==null) return null;
        // Push to in-flight before removing from the retry set so a crash cannot drop the event.
        lists.leftPush(PROCESSING,member);
        zsets.remove(RETRY,member);
        return member;
    }

    private void moveToFailed(ListOperations<String,String> lists, ZSetOperations<String,String> zsets,
                              String raw, String payload) {
        lists.leftPush(FAILED,payload);
        zsets.remove(RETRY,raw);
        lists.remove(PROCESSING,1,raw);
    }
}
