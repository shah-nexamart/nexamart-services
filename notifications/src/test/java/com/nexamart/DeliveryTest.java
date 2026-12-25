package com.nexamart;
import org.junit.jupiter.api.Test;
import static org.junit.jupiter.api.Assertions.*;
import static org.mockito.Mockito.*;
import org.springframework.web.server.ResponseStatusException;
import org.springframework.data.redis.core.StringRedisTemplate;

class DeliveryTest {
    @Test void rendersShippingTemplateAsEscapedHtml(){
        var event=new Delivery.Notice(null,"user@example.org",null,"order.shipped","<sample>");
        assertTrue(Delivery.emailBody(event).contains("&lt;sample&gt;"));
        assertTrue(Delivery.emailBody(event).contains("dispatched"));
    }
    @Test void orderSubject(){
        var event=new Delivery.Notice(null,"user@example.org",null,"order.shipped","NX-123");
        assertEquals("Order NX-123 shipped",Delivery.subject(event));
    }
    @Test void rejectsUntrustedCall(){
        var redis=mock(StringRedisTemplate.class);
        var delivery=new Delivery(redis,null,null,"internal");
        assertThrows(ResponseStatusException.class,()->delivery.enqueue("external",null));
        verifyNoInteractions(redis);
    }
}
