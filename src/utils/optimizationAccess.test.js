import assert from 'node:assert/strict';
import test from 'node:test';

import { optimizationAccess } from './optimizationAccess.js';

test('Optimization permits open deployments and approved GitHub roles', () => {
  assert.equal(optimizationAccess({ isConfigured: false, isLoading: false }).state, 'allowed');
  assert.equal(optimizationAccess({ isConfigured: true, isLoading: false, isAuthenticated: true, permission: 'user' }).state, 'allowed');
  assert.equal(optimizationAccess({ isConfigured: true, isLoading: false, isAuthenticated: true, permission: 'admin' }).state, 'allowed');
});

test('Optimization waits for authentication and rejects anonymous or unallowlisted sessions', () => {
  assert.equal(optimizationAccess({ isConfigured: true, isLoading: true }).state, 'loading');
  assert.equal(optimizationAccess({ isConfigured: true, isLoading: false, isAuthenticated: false }).state, 'sign-in-required');
  assert.equal(optimizationAccess({ isConfigured: true, isLoading: false, isAuthenticated: true, permission: 'none' }).state, 'forbidden');
});