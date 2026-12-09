import { describe, expect, it } from 'vitest';
import type { ClipWithOwner } from '../src/clips/repo.js';
import { ClipCard, GameFilter, gameIconPath } from '../src/web/components.js';

function item(gameName: string | null, steamAppId: number | null): ClipWithOwner {
  return {
    clip: {
      id: 'abc123', title: 'Clutch', gameName, steamAppId, durationMs: 42_000, kind: 'clip', transcodeState: null,
      createdAt: new Date('2026-11-01T10:00:00Z'), recordedAt: null, mediaVersion: 0, thumbVersion: 0,
    },
    owner: { id: 'u1', username: 'nova', displayName: 'Nova', avatarVersion: 0, frame: null },
    views: 0,
    tagged: [],
    taggedNames: [],
  } as unknown as ClipWithOwner;
}

describe('game icons on the website', () => {
  it('builds the icon path like the app does', () => {
    expect(gameIconPath({ gameName: 'Counter-Strike 2', steamAppId: 730 })).toBe('/game-icon?steam=730&name=Counter-Strike+2');
    expect(gameIconPath({ gameName: 'Tom & Jerry®', steamAppId: null })).toBe('/game-icon?name=Tom+%26+Jerry%C2%AE');
  });

  it('shows a round icon on each game chip', async () => {
    const html = String(await GameFilter({ games: [{ gameName: 'Counter-Strike 2', steamAppId: 730, count: 3 }], basePath: '/feed' }));
    expect(html).toContain('<img class="chip-icon" src="/game-icon?steam=730&amp;name=Counter-Strike+2"');
    expect(html).not.toContain('chip-art');
  });

  it("leads a card with the game's icon and the owner's picture as its badge", async () => {
    const html = String(await ClipCard({ item: item('Counter-Strike 2', 730) }));
    expect(html).toContain('class="card-lead"');
    expect(html).toContain('<img class="lead-icon" src="/game-icon?steam=730&amp;name=Counter-Strike+2"');
    expect(html).toMatch(/class="lead-badge"><span class="avatar/);
    expect(html).toMatch(/Nova<\/a>\s*<span>Counter-Strike 2<\/span>/);
  });

  it('shows only the picture on a card without a game', async () => {
    const html = String(await ClipCard({ item: item(null, null) }));
    expect(html).not.toContain('lead-icon');
    expect(html).toContain('class="person-link card-avatar"');
  });
});

describe('top reaction on cards', () => {
  it('shows the most picked emoji with its count', async () => {
    const html = String(await ClipCard({ item: { ...item(null, null), reactions: { counts: { '🔥': 3, '😂': 1 }, mine: null } } }));
    expect(html).toContain('class="top-rx"');
    expect(html).toContain('🔥 3');
  });

  it('shows nothing when nobody reacted', async () => {
    expect(String(await ClipCard({ item: { ...item(null, null), reactions: { counts: {}, mine: null } } }))).not.toContain('top-rx');
    expect(String(await ClipCard({ item: item(null, null) }))).not.toContain('top-rx');
  });
});
