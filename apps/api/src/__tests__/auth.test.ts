import { describe, expect, it } from 'vitest';
import request from 'supertest';
import { app } from '../app.js';

describe('Session authentication boundary', () => {
  it('rejects the current-user endpoint without a session', async () => {
    const response = await request(app).get('/api/auth/me');
    expect(response.status).toBe(401);
  });

  it('rejects project access without a session', async () => {
    const response = await request(app).get('/api/projects');
    expect(response.status).toBe(401);
  });

  it('allows logout without a session and clears the cookie', async () => {
    const response = await request(app).post('/api/auth/logout');
    expect(response.status).toBe(204);
    expect(response.headers['set-cookie']?.[0]).toContain('Max-Age=0');
  });
});
