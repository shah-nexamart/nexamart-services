package com.nexamart;

import org.springframework.context.annotation.Bean;
import org.springframework.context.annotation.Configuration;
import org.thymeleaf.spring6.SpringTemplateEngine;

@Configuration
class MailTemplates {
    @Bean
    SpringTemplateEngine emailTemplateEngine() {
        return Delivery.createTemplateEngine();
    }
}
