import assert from 'node:assert/strict';
import test from 'node:test';
import { createRemoteViewTickets } from '../src/remote-view/tickets.js';

test('a ticket is random, scoped to its issuing session and redeemable once', () => {
    const tickets = createRemoteViewTickets({ now: () => 10, ttlMs: 20 });
    const session = {
        sessionId: 'one', requestId: 'article', viewOnly: true, verificationId: 'verification',
        origin: 'https://publisher.test', url: 'https://publisher.test/article'
    };
    const issued = tickets.issue(session);
    assert.match(issued.ticket, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(issued.expiresAt, 30);
    assert.notEqual(tickets.issue(session).ticket, issued.ticket);
    assert.equal(tickets.consume(issued.ticket, 'two'), null);
    assert.deepEqual(tickets.consume(issued.ticket, 'one'), { ...session, expiresAt: 30 });
    assert.equal(tickets.consume(issued.ticket, 'one'), null);
});

test('tickets expire at their deadline with an injected clock', () => {
    let timestamp = 100;
    const tickets = createRemoteViewTickets({ now: () => timestamp, ttlMs: 50 });
    const { ticket } = tickets.issue({ sessionId: 'session', requestId: 'request', viewOnly: false });
    timestamp = 150;
    assert.equal(tickets.consume(ticket, 'session'), null);
});
