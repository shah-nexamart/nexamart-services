package com.nexamart;

import org.springframework.boot.SpringApplication;
import org.springframework.boot.autoconfigure.SpringBootApplication;
import org.springframework.scheduling.annotation.EnableScheduling;

@SpringBootApplication
@EnableScheduling
public class Notifications {
    public static void main(String[] args) {
        SpringApplication.run(Notifications.class, args);
    }
}
