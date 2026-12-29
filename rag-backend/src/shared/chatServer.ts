export interface ChatServer {
  baseURL: string;
  apiKey: string;
  model: string;
  gateway: boolean;
}

/**
 * Where chat calls go: the local model, unless GATEWAY_URL is set.
 * A gateway is any server with an OpenAI-compatible API and a key, such as Setu.
 */
export function chatServer(localModel = 'local'): ChatServer {
  const {
    GATEWAY_URL: url,
    GATEWAY_API_KEY: key,
    GATEWAY_MODEL: model,
  } = process.env;
  if (!url) {
    return {
      baseURL: process.env.LOCAL_CHAT_URL || 'http://localhost:8081/v1',
      apiKey: 'not-needed',
      model: localModel,
      gateway: false,
    };
  }
  if (!key) throw new Error('GATEWAY_URL is set, but GATEWAY_API_KEY is not');
  return {
    baseURL: url.replace(/\/$/, ''),
    apiKey: key,
    model: model || 'local',
    gateway: true,
  };
}

/** fetch that logs the gateway's request ID, so an answer can be found in the gateway's records. */
export async function chatFetch(
  url: string,
  init?: RequestInit,
): Promise<Response> {
  const response = await fetch(url, init);
  const id = response.headers.get('x-request-id');
  if (id) console.log(`chat request ${id}: ${response.status}`);
  return response;
}
