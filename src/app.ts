import Fastify from "fastify";

// Builds the app without listening, so tests can call it with app.inject().
export function buildApp() {
  return Fastify({ logger: true });
}
