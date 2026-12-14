export interface Config {
  port: number;
}

// Config comes only from environment variables. Tests pass their own object.
export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  return {
    port: Number(env.PORT ?? 3000),
  };
}
