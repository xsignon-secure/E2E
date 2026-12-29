/**
 * Clients decide from these annotations whether to ask the person before a
 * call, so a tool that can click or submit must never claim to be read-only.
 */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { createServer } from '../dist/server.js';

async function listTools() {
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  const server = createServer();
  const client = new Client({ name: 'annotations-test', version: '1.0.0' });
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  try {
    return (await client.listTools()).tools;
  } finally {
    await client.close();
  }
}

const tools = await listTools();
const byName = (name) => tools.find((tool) => tool.name === name);

test('no tool that takes page steps claims to be read-only', () => {
  const withSteps = tools.filter((tool) => tool.inputSchema.properties?.actions);
  assert.deepEqual(
    withSteps.map((tool) => tool.name).sort(),
    ['audit-accessibility', 'audit-performance', 'compare-visual-state', 'inspect-page', 'save-login', 'validate-selector'],
  );
  for (const tool of withSteps) assert.equal(tool.annotations.readOnlyHint, false, tool.name);
});

test('every tool that takes page steps says its steps can change data and are not repeatable', () => {
  for (const name of ['inspect-page', 'validate-selector', 'audit-accessibility', 'audit-performance', 'compare-visual-state', 'save-login']) {
    const { title, ...hints } = byName(name).annotations;
    assert.deepEqual(hints, { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true }, name);
  }
});

test('tools that only read stay read-only', () => {
  for (const name of ['get-failure', 'analyze-history', 'check-links', 'check-mocks', 'list-tests']) {
    assert.equal(byName(name).annotations.readOnlyHint, true, name);
  }
});
