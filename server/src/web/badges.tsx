import Html from '@kitajs/html';
import { achievementById, ACCENTS, PROFILE_BADGES, rarityLabel, rarityTier, THEMES, type CosmeticKind, type EarnedAchievement } from '@klipt/shared';
import { esc as e } from './escape.js';
import { Avatar } from './layout.js';

const CATEGORY: Record<string, string> = { milestones: 'Milestone', social: 'With friends', editor: 'Editor', hidden: 'Secret' };
const KIND: Record<CosmeticKind, string> = { accent: 'Accent colour', theme: 'Theme', frame: 'Avatar frame', banner: 'Profile banner' };

const DATE = new Intl.DateTimeFormat('en', { day: 'numeric', month: 'short', year: 'numeric', timeZone: 'Europe/Bratislava' });

/** What a reward looks like, small: the colour, the theme, the frame on their picture, the banner. */
function RewardPreview(props: { reward: string; who: { name: string; avatarUrl: string | null } }): JSX.Element {
  const [kind, id] = props.reward.split(':') as [CosmeticKind, string];
  if (kind === 'accent') return <span class="swatch" style={`--c:${ACCENTS.find((a) => a.id === id)?.color ?? 'transparent'}`}></span>;
  if (kind === 'theme') {
    const t = THEMES.find((x) => x.id === id);
    return <span class="theme-chip" style={`--b:${t?.tokens['--bg'] ?? ''};--s:${t?.tokens['--surface-3'] ?? ''}`}></span>;
  }
  if (kind === 'frame') return <Avatar name={props.who.name} url={props.who.avatarUrl} frame={id} size="sm" />;
  return <span class={`banner-chip banner-${e(id)}`}></span>;
}

/** An achievement in full, shown while its medal is hovered or focused (CSS; app.js keeps it on screen). */
function AchievementCard(props: { a: EarnedAchievement; who: { name: string; avatarUrl: string | null } }): JSX.Element {
  const { a } = props;
  const def = achievementById(a.id);
  const tier = rarityTier(a.rarity);
  const kind = a.reward ? (a.reward.split(':')[0] as CosmeticKind) : null;
  return (
    <span class={`ach-card rarity-${tier.id}`} role="tooltip">
      <span class="ach-top">
        <span class="ach-icon" aria-hidden="true">{e(a.icon)}</span>
        <span class="ach-title">
          <small>{e(CATEGORY[def?.category ?? ''] ?? 'Achievement')}</small>
          <strong>{e(a.name)}</strong>
        </span>
      </span>
      <span class="ach-body">
        <span class="ach-desc">{e(a.description)}.</span>
        <span class="ach-rarity">
          <b>{tier.name}</b>
          <span>{rarityLabel(a.rarity)}</span>
        </span>
        {a.reward && kind ? (
          <span class="ach-reward">
            <span class="ach-preview"><RewardPreview reward={a.reward} who={props.who} /></span>
            <span class="ach-reward-text">
              <small>Unlocked · {KIND[kind]}</small>
              <strong>{e(a.rewardName ?? '')}</strong>
            </span>
          </span>
        ) : (
          ''
        )}
      </span>
      <span class="ach-foot">✓ Earned {DATE.format(new Date(a.earnedAt))}</span>
    </span>
  );
}

function Medal(props: { a: EarnedAchievement; who: { name: string; avatarUrl: string | null }; withName?: boolean }): JSX.Element {
  const tier = rarityTier(props.a.rarity);
  return (
    <li class={`medal rarity-${tier.id}`} tabindex="0" aria-label={e(`${props.a.name}, ${tier.name}: ${props.a.description}`)}>
      <span class="medal-icon" aria-hidden="true">{e(props.a.icon)}</span>
      {props.withName ? <span class="medal-name">{e(props.a.name)}</span> : ''}
      <AchievementCard a={props.a} who={props.who} />
    </li>
  );
}

/**
 * Someone's rarest badges up front (`earned` comes rarest first), the rest behind "+N". Hovering or
 * focusing one shows its full card: what it's for, how rare, what it unlocked and when.
 */
export function RarestBadges(props: { earned: EarnedAchievement[]; who: { name: string; avatarUrl: string | null } }): JSX.Element {
  if (props.earned.length === 0) return <></>;
  const top = props.earned.slice(0, PROFILE_BADGES);
  const rest = props.earned.length - top.length;
  return (
    <div class="badge-row">
      <ul class="medals" aria-label="Rarest achievements">
        {top.map((a) => <Medal a={a} who={props.who} withName />)}
      </ul>
      {rest > 0 ? (
        <details class="badge-more">
          <summary class="medal more" aria-label={`All ${props.earned.length} achievements`}>+{String(rest)}</summary>
          <div class="badge-all">
            <p class="badge-all-head">{String(props.earned.length)} achievements, rarest first</p>
            <ul class="medals all">{props.earned.map((a) => <Medal a={a} who={props.who} />)}</ul>
          </div>
        </details>
      ) : (
        ''
      )}
    </div>
  );
}
