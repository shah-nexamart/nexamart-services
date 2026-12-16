FROM maven:3.9-eclipse-temurin-21 AS build
WORKDIR /app
COPY pom.xml .
RUN --mount=type=cache,target=/root/.m2 mvn -q -B dependency:go-offline
COPY src src
RUN --mount=type=cache,target=/root/.m2 mvn -B -q package
FROM eclipse-temurin:21-jre
COPY --from=build /app/target/notifications-1.0.0.jar /app.jar
USER 10001
CMD ["java","-jar","/app.jar"]
