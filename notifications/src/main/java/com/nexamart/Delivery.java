package com.nexamart;

import com.fasterxml.jackson.databind.ObjectMapper;
import com.twilio.http.TwilioRestClient;
import com.twilio.rest.api.v2010.account.Message;
import com.twilio.type.PhoneNumber;
import jakarta.validation.Valid;
import jakarta.validation.constraints.Email;
import jakarta.validation.constraints.NotBlank;
import jakarta.validation.constraints.Pattern;
import java.time.Duration;
import java.util.UUID;
import org.springframework.beans.factory.annotation.Value;
import org.springframework.data.redis.core.StringRedisTemplate;
import org.springframework.http.HttpStatus;
import org.springframework.mail.javamail.JavaMailSender;
import org.springframework.mail.javamail.MimeMessageHelper;
import org.springframework.scheduling.annotation.Scheduled;
import org.springframework.web.bind.annotation.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.web.util.HtmlUtils;

@RestController
class Delivery {
    record Notice(UUID id, @NotBlank @Email String email, String phone,
                  @NotBlank @Pattern(regexp="welcome|order[.](placed|confirmed|shipped|delivered|cancelled)") String type,
                  String order) {}
    static final String QUEUE="nexamart:events";
    static final String PROCESSING=QUEUE+":inflight";
    private final StringRedisTemplate redis;
    private final JavaMailSender mail;
    private final ObjectMapper json;
    private final String key;

    Delivery(StringRedisTemplate redis, JavaMailSender mail, ObjectMapper json,
             @Value("${INTERNAL_KEY}") String key) {
        this.redis=redis;
        this.mail=mail;
        this.json=json;
        this.key=key;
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

    private void send(Notice n) throws Exception {
        String prefix="notice:"+n.id();
        String from=System.getenv("MAIL_FROM");
        if (from!=null && !from.isBlank() && !redis.hasKey(prefix+":email")) {
            var helper=new MimeMessageHelper(mail.createMimeMessage(),"UTF-8");
            helper.setFrom(from);
            helper.setTo(n.email());
            helper.setSubject(subject(n));
            String message="welcome".equals(n.type()) ? "Your account is ready." : "View the latest details in your order history.";
            helper.setText("<h1>"+HtmlUtils.htmlEscape(subject(n))+"</h1><p>"+message+"</p><p>NexaMart</p>",true);
            mail.send(helper.getMimeMessage());
            redis.opsForValue().set(prefix+":email","sent",Duration.ofDays(14));
        }
        String sid=System.getenv("TWILIO_ACCOUNT_SID");
        if (sid!=null && !sid.isBlank() && n.phone()!=null && n.phone().startsWith("+")
                && n.type().startsWith("order.") && !redis.hasKey(prefix+":sms")) {
            var client=new TwilioRestClient.Builder(sid,System.getenv("TWILIO_AUTH_TOKEN")).build();
            Message.creator(new PhoneNumber(n.phone()),new PhoneNumber(System.getenv("TWILIO_FROM")),subject(n)).create(client);
            redis.opsForValue().set(prefix+":sms","sent",Duration.ofDays(14));
        }
        redis.opsForList().leftPush("nexamart:activity",n.type()+" "+n.id());
        redis.opsForList().trim("nexamart:activity",0,99);
    }

    // One worker owns the in-flight list and recovers an interrupted delivery on restart.
    @Scheduled(fixedDelay=250)
    void process() {
        var lists=redis.opsForList();
        String raw=lists.index(PROCESSING,-1);
        if(raw==null) raw=lists.rightPopAndLeftPush(QUEUE,PROCESSING);
        if(raw==null) return;
        for(int i=0;i<4;i++) {
            try {
                send(json.readValue(raw,Notice.class));
                lists.remove(PROCESSING,1,raw);
                return;
            } catch(Exception failure) {
                if(i<3) {
                    try { Thread.sleep(1000L<<i); }
                    catch(InterruptedException e) { Thread.currentThread().interrupt(); return; }
                }
            }
        }
        lists.rightPopAndLeftPush(PROCESSING,QUEUE+":failed");
    }
}
