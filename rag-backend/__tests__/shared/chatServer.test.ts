import { chatServer } from '../../src/shared/chatServer.js';

describe('chatServer', () => {
  const before = { ...process.env };
  beforeEach(() => {
    for (const name of ['URL', 'API_KEY', 'MODEL'])
      delete process.env[`GATEWAY_${name}`];
    process.env.LOCAL_CHAT_URL = 'http://localhost:1/v1';
  });
  afterAll(() => {
    process.env = before;
  });

  it('uses the local model when no gateway is set, whatever else is', () => {
    process.env.GATEWAY_URL = '';
    process.env.GATEWAY_API_KEY = 'secret';
    expect(chatServer('qwen')).toEqual({
      baseURL: 'http://localhost:1/v1',
      apiKey: 'not-needed',
      model: 'qwen',
      gateway: false,
    });
  });

  it('uses the gateway and its own model names when set', () => {
    process.env.GATEWAY_URL = 'http://gateway/v1/';
    process.env.GATEWAY_API_KEY = 'secret';
    process.env.GATEWAY_MODEL = 'claude';
    expect(chatServer('qwen')).toEqual({
      baseURL: 'http://gateway/v1',
      apiKey: 'secret',
      model: 'claude',
      gateway: true,
    });
  });

  it('never falls back to another server when the key is missing', () => {
    process.env.GATEWAY_URL = 'http://gateway/v1';
    expect(() => chatServer()).toThrow('GATEWAY_API_KEY');
  });
});
