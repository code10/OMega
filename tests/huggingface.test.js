import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  parseHuggingFaceModelRef,
  createProvider,
  OMAgent,
  ModelService
} from '../dist/index.js';

describe('Hugging Face Hub & Inference Router Integration', () => {
  it('parseHuggingFaceModelRef parses hf:, hf://, huggingface:, URL, and bare repo IDs', () => {
    const r1 = parseHuggingFaceModelRef('hf:google/gemma-3-4b-it');
    assert.ok(r1);
    assert.equal(r1.repoId, 'google/gemma-3-4b-it');
    assert.equal(r1.owner, 'google');
    assert.equal(r1.modelName, 'gemma-3-4b-it');
    assert.equal(r1.revision, 'main');
    assert.equal(r1.localId, 'gemma-3-4b-it');
    assert.equal(r1.isExplicitHf, true);

    const r2 = parseHuggingFaceModelRef('hf://Qwen/Qwen2.5-3B-Instruct@v1.0');
    assert.ok(r2);
    assert.equal(r2.repoId, 'Qwen/Qwen2.5-3B-Instruct');
    assert.equal(r2.revision, 'v1.0');
    assert.equal(r2.localId, 'qwen2.5-3b-instruct');

    const r3 = parseHuggingFaceModelRef('https://huggingface.co/meta-llama/Llama-3.2-3B-Instruct');
    assert.ok(r3);
    assert.equal(r3.repoId, 'meta-llama/Llama-3.2-3B-Instruct');
    assert.equal(r3.isExplicitHf, true);

    assert.equal(parseHuggingFaceModelRef('google/gemma-3-4b-it'), null);
    const r4 = parseHuggingFaceModelRef('google/gemma-3-4b-it', { allowBareRepoId: true });
    assert.ok(r4);
    assert.equal(r4.repoId, 'google/gemma-3-4b-it');
    assert.equal(r4.isExplicitHf, false);

    assert.equal(parseHuggingFaceModelRef('not-a-repo'), null);
  });

  it('createProvider registers huggingface and hf alias pointing to router.huggingface.co/v1', () => {
    const p1 = createProvider({ provider: 'huggingface', model: 'google/gemma-3-4b-it', apiKey: 'hf_test_token' });
    assert.equal(p1.name, 'huggingface');
    assert.equal(p1.model, 'google/gemma-3-4b-it');
    assert.equal(p1.baseUrl, 'https://router.huggingface.co/v1');

    const p2 = createProvider({ provider: 'hf', model: 'Qwen/Qwen2.5-72B-Instruct', apiKey: 'hf_test_token' });
    assert.equal(p2.name, 'huggingface');
    assert.equal(p2.model, 'Qwen/Qwen2.5-72B-Instruct');
    assert.equal(p2.baseUrl, 'https://router.huggingface.co/v1');
  });

  it('OMAgent normalizes hf -> huggingface and validates HF_TOKEN credentials', () => {
    assert.equal(OMAgent.normalizeProvider('hf'), 'huggingface');
    assert.equal(OMAgent.normalizeProvider('huggingface'), 'huggingface');

    const agent = new OMAgent({ provider: 'mock' });
    const prevHf = process.env.HF_TOKEN;
    const prevApi = process.env.HUGGINGFACE_API_KEY;
    const prevHub = process.env.HUGGINGFACEHUB_API_TOKEN;
    delete process.env.HF_TOKEN;
    delete process.env.HUGGINGFACE_API_KEY;
    delete process.env.HUGGINGFACEHUB_API_TOKEN;
    try {
      const cred = agent.checkProviderCredentials('hf');
      assert.equal(cred.ok, false);
      assert.equal(cred.envVar, 'HF_TOKEN');
    } finally {
      if (prevHf !== undefined) process.env.HF_TOKEN = prevHf;
      if (prevApi !== undefined) process.env.HUGGINGFACE_API_KEY = prevApi;
      if (prevHub !== undefined) process.env.HUGGINGFACEHUB_API_TOKEN = prevHub;
    }
  });

  it('ModelService.listModels supports huggingface and hf', async () => {
    const models = await ModelService.listModels({ provider: 'hf' });
    assert.ok(Array.isArray(models) && models.length > 0);
    assert.ok(models.every((m) => m.provider === 'huggingface' && m.target === 'cloud'));
  });
});
