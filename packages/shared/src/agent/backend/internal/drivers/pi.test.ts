import { describe, expect, it } from 'bun:test';
import { piDriver } from './pi.ts';

describe('piDriver.buildRuntime custom endpoint models', () => {
  it('preserves explicit per-model supportsImages values', () => {
    const runtime = piDriver.buildRuntime({
      context: {
        provider: 'pi',
        authType: 'api_key',
        resolvedModel: 'vision-model',
        capabilities: { needsHttpPoolServer: false },
        connection: {
          slug: 'custom-endpoint',
          name: 'Custom Endpoint',
          providerType: 'pi',
          authType: 'api_key',
          baseUrl: 'http://127.0.0.1:11111/v1',
          customEndpoint: { api: 'anthropic-messages', supportsImages: true },
          models: [
            { id: 'vision-model', contextWindow: 262_144, supportsImages: true },
            { id: 'text-only-model', supportsImages: false },
            { id: 'plain-model' },
          ],
          createdAt: Date.now(),
        } as any,
      },
      coreConfig: {} as any,
      hostRuntime: {} as any,
      resolvedPaths: {
        piServerPath: '/tmp/pi-agent-server.js',
        interceptorBundlePath: '/tmp/interceptor.cjs',
        nodeRuntimePath: '/usr/bin/node',
      },
    });

    expect(runtime.customModels).toEqual([
      { id: 'vision-model', contextWindow: 262_144, supportsImages: true },
      { id: 'text-only-model', supportsImages: false },
      'plain-model',
    ]);
  });
});

describe('piDriver.buildRuntime managed space image facts (POO-286)', () => {
  it('propagates gateway facts as explicit per-model supportsImages on polo-space connections', () => {
    const runtime = piDriver.buildRuntime({
      context: {
        provider: 'pi',
        authType: 'api_key',
        resolvedModel: 'glm-5.3',
        capabilities: { needsHttpPoolServer: false },
        connection: {
          slug: 'polo-space-ws-123',
          name: 'Polo Space',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          baseUrl: 'https://gateway.example.com/v1',
          customEndpoint: { api: 'openai-completions', supportsImages: true },
          managedBy: 'admin',
          models: ['glm-5.3', 'deepseek-flash', 'unlisted-space-model'],
          createdAt: Date.now(),
        } as any,
      },
      coreConfig: {} as any,
      hostRuntime: {} as any,
      resolvedPaths: {
        piServerPath: '/tmp/pi-agent-server.js',
        interceptorBundlePath: '/tmp/interceptor.cjs',
        nodeRuntimePath: '/usr/bin/node',
      },
    });

    expect(runtime.customModels).toEqual([
      { id: 'glm-5.3', supportsImages: false },
      { id: 'deepseek-flash', supportsImages: true },
      'unlisted-space-model',
    ]);
  });

  it('leaves string models untouched on user-built pi_compat connections', () => {
    const runtime = piDriver.buildRuntime({
      context: {
        provider: 'pi',
        authType: 'api_key',
        resolvedModel: 'glm-5.3',
        capabilities: { needsHttpPoolServer: false },
        connection: {
          slug: 'my-gateway',
          name: 'My Gateway',
          providerType: 'pi_compat',
          authType: 'api_key_with_endpoint',
          baseUrl: 'https://elsewhere.example.com/v1',
          customEndpoint: { api: 'openai-completions', supportsImages: true },
          models: ['glm-5.3'],
          createdAt: Date.now(),
        } as any,
      },
      coreConfig: {} as any,
      hostRuntime: {} as any,
      resolvedPaths: {
        piServerPath: '/tmp/pi-agent-server.js',
        interceptorBundlePath: '/tmp/interceptor.cjs',
        nodeRuntimePath: '/usr/bin/node',
      },
    });

    expect(runtime.customModels).toEqual(['glm-5.3']);
  });
});
