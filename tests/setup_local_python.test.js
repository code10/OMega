import test from 'node:test';
import assert from 'node:assert/strict';
import { selectTorchInstallPlan } from '../scripts/setup-local-python.mjs';

test('selectTorchInstallPlan selects cu126 for Pascal GTX 1050 Ti with driver 560.94', () => {
  const plan = selectTorchInstallPlan({
    platform: 'win32',
    arch: 'x64',
    nvidiaGpus: [{ name: 'NVIDIA GeForce GTX 1050 Ti', driverVersion: '560.94', computeCap: '6.1' }]
  });
  assert.equal(plan.backend, 'cuda');
  assert.equal(plan.cudaTag, 'cu126');
  assert.equal(plan.torchIndexUrl, 'https://download.pytorch.org/whl/cu126');
  assert.ok(plan.extraPackages.includes('bitsandbytes'));
});

test('selectTorchInstallPlan selects cu126 for RTX 3090 Ti on driver 560 and cu128 on driver 575', () => {
  const plan560 = selectTorchInstallPlan({
    platform: 'win32',
    arch: 'x64',
    nvidiaGpus: [{ name: 'NVIDIA GeForce RTX 3090 Ti', driverVersion: '560.94', computeCap: '8.6' }]
  });
  assert.equal(plan560.backend, 'cuda');
  assert.equal(plan560.cudaTag, 'cu126');

  const plan575 = selectTorchInstallPlan({
    platform: 'linux',
    arch: 'x64',
    nvidiaGpus: [{ name: 'NVIDIA GeForce RTX 3090 Ti', driverVersion: '575.10', computeCap: '8.6' }]
  });
  assert.equal(plan575.backend, 'cuda');
  assert.equal(plan575.cudaTag, 'cu128');
});

test('selectTorchInstallPlan selects cu128 for RTX 5090 Blackwell', () => {
  const plan = selectTorchInstallPlan({
    platform: 'win32',
    arch: 'x64',
    nvidiaGpus: [{ name: 'NVIDIA GeForce RTX 5090', driverVersion: '572.16', computeCap: '12.0' }]
  });
  assert.equal(plan.backend, 'cuda');
  assert.equal(plan.cudaTag, 'cu128');
  assert.equal(plan.torchIndexUrl, 'https://download.pytorch.org/whl/cu128');
});

test('selectTorchInstallPlan selects MPS + optional mlx-lm for Apple Silicon', () => {
  const plan = selectTorchInstallPlan({
    platform: 'darwin',
    arch: 'arm64',
    nvidiaGpus: []
  });
  assert.equal(plan.backend, 'mps');
  assert.equal(plan.torchIndexUrl, null);
  assert.ok(plan.optionalPackages.includes('mlx-lm'));
});

test('selectTorchInstallPlan falls back to CPU when no GPU is detected', () => {
  const plan = selectTorchInstallPlan({
    platform: 'win32',
    arch: 'x64',
    nvidiaGpus: []
  });
  assert.equal(plan.backend, 'cpu');
  assert.equal(plan.torchIndexUrl, 'https://download.pytorch.org/whl/cpu');
  assert.ok(!plan.extraPackages.includes('bitsandbytes'));
});
