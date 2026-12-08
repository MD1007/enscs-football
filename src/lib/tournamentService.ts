import db, { initDatabase, logActivity, JOKER_GROUP } from './db';
import {
  getMatchGuests,
  getShootout,
  getMatchGoalkeeperId,
  PotRules,
  calculateGroupStandings,
  calculateBestSecondPlace,
  aggregatePlayerStats,
  calculateMatchMVP,
  isGroupStageComplete,
  suggestTeamOfTournament,
} from './calculations';
import {
  Team,
  Player,
  Match,
  MatchEvent,
  TournamentRule,
  TournamentData,
  GroupId,
  StandingRow,
  ActivityLog,
  AwardKey,
  AwardStatus,
  AwardItem,
  TournamentAwardsState,
} from './types';

// Ensure database is initialized
initDatabase();

export function getFullTournamentData(options?: { isAdmin?: boolean }): TournamentData {
  // 1. Teams
  const teamsRaw = db.prepare(`
    SELECT t.*, p.name as captain_name, gp.name as goalkeeper_name
    FROM teams t
    LEFT JOIN players p ON t.captain_id = p.id
    LEFT JOIN players gp ON t.goalkeeper_id = gp.id
    ORDER BY t.group_id ASC, t.name ASC
  `).all() as any[];

  // 2. Players
  // Jokers (guest players) sit in a hidden squad that is never listed as a team.
  const playersRaw = (db.prepare(`
    SELECT p.*, t.name as team_name, t.group_id as team_group
    FROM players p
    JOIN teams t ON p.team_id = t.id
    ORDER BY p.team_id ASC, p.is_captain DESC, p.name ASC
  `).all() as any[]).map(({ team_group, ...p }) => ({ ...p, is_joker: team_group === JOKER_GROUP }));

  // Map players into teams
  const playersByTeam: Record<number, Player[]> = {};
  for (const p of playersRaw) {
    if (!playersByTeam[p.team_id]) playersByTeam[p.team_id] = [];
    playersByTeam[p.team_id].push({
      ...p,
      is_captain: Boolean(p.is_captain),
      is_goalkeeper: Boolean(p.is_goalkeeper),
      position: p.position || 'Attacker',
    });
  }

  const teams: Team[] = teamsRaw
    .filter((t) => t.group_id !== JOKER_GROUP)
    .map((t) => ({
      ...t,
      players: playersByTeam[t.id] || [],
    }));

  // 3. Matches & Events
  const matchesRaw = db.prepare(`
    SELECT m.*,
           ht.name as home_team_name, ht.color as home_team_color,
           at.name as away_team_name, at.color as away_team_color,
           mp.name as mvp_player_name,
           mt.name as mvp_team_name
    FROM matches m
    LEFT JOIN teams ht ON m.home_team_id = ht.id
    LEFT JOIN teams at ON m.away_team_id = at.id
    LEFT JOIN players mp ON m.mvp_player_id = mp.id
    LEFT JOIN teams mt ON mp.team_id = mt.id
    ORDER BY CASE 
               WHEN m.stage = 'group' THEN 1
               WHEN m.stage = 'playoff' THEN 2
               WHEN m.stage = 'semi_final' THEN 3
               WHEN m.stage = 'third_place' THEN 4
               WHEN m.stage = 'final' THEN 5
             END ASC,
             m.matchday ASC, 
             m.id ASC
  `).all() as any[];

  const eventsRaw = db.prepare(`
    SELECT e.*, 
           p.name as player_name, 
           t.name as team_name,
           ap.name as assister_name
    FROM match_events e
    JOIN players p ON e.player_id = p.id
    JOIN teams t ON e.team_id = t.id
    LEFT JOIN players ap ON e.assister_id = ap.id
    ORDER BY COALESCE(e.minute, 999) ASC, e.id ASC
  `).all() as any[];

  const eventsByMatch: Record<number, MatchEvent[]> = {};
  for (const ev of eventsRaw) {
    if (!eventsByMatch[ev.match_id]) eventsByMatch[ev.match_id] = [];
    eventsByMatch[ev.match_id].push(ev);
  }

  const playerNameById: Record<number, string> = {};
  const jokerIds = new Set<number>();
  for (const p of playersRaw) {
    playerNameById[p.id] = p.name;
    if (p.is_joker) jokerIds.add(p.id);
  }

  const matches: Match[] = matchesRaw.map(({ guests_json, shootout_json, ...m }) => {
    const match: Match = {
      ...m,
      is_time_set: Boolean(m.is_time_set),
      shootout: getShootout({ shootout_json } as any).map((k) => ({
        ...k,
        player_name: k.player_id ? playerNameById[k.player_id] || null : null,
      })),
      guests: getMatchGuests({ guests_json } as any)
        .filter((g) => playerNameById[g.player_id])
        .map((g) => ({ ...g, player_name: playerNameById[g.player_id] })),
      events: eventsByMatch[m.id] || [],
    };

    // Mark events made by that match's goalkeeper or by a guest player.
    const homeGK = getMatchGoalkeeperId(match, 'home', playersRaw, teams);
    const awayGK = getMatchGoalkeeperId(match, 'away', playersRaw, teams);
    const guestIds = new Set((match.guests || []).map((g) => g.player_id));
    match.events = (match.events || []).map((ev) => ({
      ...ev,
      player_is_gk: ev.player_id === homeGK || ev.player_id === awayGK,
      assister_is_gk: Boolean(ev.assister_id) && (ev.assister_id === homeGK || ev.assister_id === awayGK),
      player_is_guest: guestIds.has(ev.player_id) || jokerIds.has(ev.player_id),
      assister_is_guest: Boolean(ev.assister_id) && (guestIds.has(ev.assister_id!) || jokerIds.has(ev.assister_id!)),
    }));
    return match;
  });

  // 4. Tournament Rules
  const rules = db.prepare('SELECT * FROM tournament_rules ORDER BY display_order ASC').all() as TournamentRule[];

  // 5. Settings
  const settingsRaw = db.prepare('SELECT * FROM tournament_settings').all() as { key: string; value: string }[];
  const settings: Record<string, string> = {};
  for (const s of settingsRaw) {
    // Internal one-time-correction markers are not tournament settings.
    if (s.key.startsWith('datafix_')) continue;
    settings[s.key] = s.value;
  }

  const customWeights = {
    goal: Number(settings.mvp_weight_goal ?? 4),
    assist: Number(settings.mvp_weight_assist ?? 3),
    motm: Number(settings.mvp_weight_motm ?? 3),
    gk_clean_sheet: Number(settings.mvp_weight_gk_clean_sheet ?? 4),
    def_clean_sheet: Number(settings.mvp_weight_def_clean_sheet ?? 2),
    yellow_card: Number(settings.mvp_weight_yellow_card ?? -1),
    red_card: Number(settings.mvp_weight_red_card ?? -3),
    gk_goal: Number(settings.mvp_weight_gk_goal ?? 15),
    gk_assist: Number(settings.mvp_weight_gk_assist ?? 6),
    gk_save: Number(settings.mvp_weight_gk_save ?? 1),
    gk_penalty_save: Number(settings.mvp_weight_gk_penalty_save ?? 5),
  };
  const minAppearances = Number(settings.pot_min_appearances ?? 1);

  // Organiser adjustments to the Player of the Tournament points
  let potManual: PotRules['manual'] = [];
  try {
    const parsed = JSON.parse(settings.pot_manual_adjustments || '[]');
    if (Array.isArray(parsed)) potManual = parsed;
  } catch {
    potManual = [];
  }
  const potRules: PotRules = {
    finalistBonus: Number(settings.pot_finalist_bonus ?? 0) || 0,
    forfeitPenalty: Number(settings.pot_forfeit_penalty ?? 0) || 0,
    manual: potManual,
  };

  // 6. Standings & Player Stats
  const standings: Record<GroupId, StandingRow[]> = {
    A: calculateGroupStandings('A', teams, matches),
    B: calculateGroupStandings('B', teams, matches),
    C: calculateGroupStandings('C', teams, matches),
  };

  const best_second = calculateBestSecondPlace(standings);

  const {
    playersWithStats,
    topScorers,
    topAssists,
    topMVPs,
    bestGoalkeepers,
    cleanSheetsLeaderboard,
    playerOfTheTournament,
    yellowCards,
    redCards,
  } = aggregatePlayerStats(
    playersRaw.map((p) => ({
      ...p,
      is_captain: Boolean(p.is_captain),
      is_goalkeeper: Boolean(p.is_goalkeeper),
      position: p.position || 'Attacker',
    })),
    teams,
    matches,
    customWeights,
    minAppearances,
    potRules
  );

  // Great-save counts are for the organiser only: visitors never receive them.
  // (The points they earn still count towards totals.)
  if (!options?.isAdmin) {
    for (const p of playersWithStats) delete p.saves;
    for (const m of matches) {
      m.home_saves = null;
      m.away_saves = null;
    }
  }

  // 7. Summary metrics
  const matchesPlayed = matches.filter((m) => m.status === 'finished').length;
  const matchesRemaining = matches.filter((m) => m.status === 'upcoming' || m.status === 'live').length;

  let totalGoals = 0;
  for (const m of matches) {
    if (m.home_score !== null && m.home_score !== undefined) totalGoals += m.home_score;
    if (m.away_score !== null && m.away_score !== undefined) totalGoals += m.away_score;
  }

  const upcomingMatches = matches
    .filter((m) => (m.status === 'upcoming' || m.status === 'live') && m.is_time_set && m.scheduled_time)
    .sort((a, b) => new Date(a.scheduled_time).getTime() - new Date(b.scheduled_time).getTime());

  const nextMatch = upcomingMatches.length > 0 ? upcomingMatches[0] : null;

  // 8. Awards Management & Server-Side Security
  const awardsRows = db.prepare('SELECT * FROM tournament_awards').all() as any[];
  const awardsRowMap: Record<string, any> = {};
  for (const r of awardsRows) {
    awardsRowMap[r.award_key] = r;
  }

  const awardMeta: Record<AwardKey, { title: string; subtitle: string }> = {
    pot: { title: 'Player of the Tournament', subtitle: 'Official Golden Ball Award 2026' },
    tott: { title: 'Team of the Tournament', subtitle: 'Official Best 7 (5 Starters + 2 Substitutes)' },
    golden_boot: { title: 'Golden Boot', subtitle: 'Tournament Top Goalscorer' },
    best_playmaker: { title: 'Best Playmaker', subtitle: 'Tournament Assist Leader' },
    best_gk: { title: 'Best Goalkeeper', subtitle: 'Golden Glove Award' },
    most_clean_sheets: { title: 'Most Clean Sheets', subtitle: 'Defensive Wall of the Tournament' },
    most_mvps: { title: 'Most Man of the Match Awards', subtitle: 'Tournament Kingpin Award' },
    most_ga: { title: 'Most Goal Contributions', subtitle: 'Most Goals + Assists (G/A)' },
  };

  // Goals + assists ranking (same order as the G+A page).
  const topContributions = playersWithStats
    .map((p) => ({ player: p, goals: p.goals || 0, assists: p.assists || 0, total: (p.goals || 0) + (p.assists || 0) }))
    .filter((r) => r.total > 0)
    .sort(
      (a, b) =>
        b.total - a.total || b.goals - a.goals || (b.player.mvps || 0) - (a.player.mvps || 0) || a.player.name.localeCompare(b.player.name)
    );

  const awardKeys: AwardKey[] = [
    'pot',
    'tott',
    'golden_boot',
    'best_playmaker',
    'best_gk',
    'most_clean_sheets',
    'most_mvps',
    'most_ga',
  ];

  const awardItems: AwardItem[] = [];

  for (const key of awardKeys) {
    const row = awardsRowMap[key] || {};
    const meta = awardMeta[key];
    const isLocked = Boolean(row.is_locked || (key === 'pot' && settings.awards_pot_locked === 'true'));
    const isRevealed = Boolean(
      row.is_revealed ||
      (key === 'pot' && settings.awards_pot_revealed === 'true') ||
      (key === 'tott' && settings.awards_tott_revealed === 'true')
    );
    const selectionMode = (row.selection_mode || (key === 'pot' ? (settings.awards_pot_mode || 'auto') : 'auto')) as 'auto' | 'manual';
    const manualWinnerId = row.winner_player_id || (key === 'pot' && settings.awards_pot_player_id ? Number(settings.awards_pot_player_id) : null);

    let candidates: any[] = [];
    let topCandidate: any = null;
    let winner: Player | null = null;
    let dataJson: any = null;

    if (key === 'pot') {
      candidates = playerOfTheTournament;
      topCandidate = playerOfTheTournament.length > 0 ? playerOfTheTournament[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    } else if (key === 'tott') {
      candidates = playersWithStats;
      if (row.data_json) {
        try {
          dataJson = JSON.parse(row.data_json);
        } catch (e) {
          dataJson = null;
        }
      }
      if (!dataJson && settings.awards_tott_data) {
        try {
          dataJson = JSON.parse(settings.awards_tott_data);
        } catch (e) {
          dataJson = null;
        }
      }
      if (!dataJson) {
        dataJson = suggestTeamOfTournament(playersWithStats, '1-2-1');
      } else {
        // A saved selection keeps its players; their numbers always come from the live stats.
        for (const slot of [...(dataJson.starters || []), ...(dataJson.substitutes || [])]) {
          const p = playersWithStats.find((x) => x.id === slot.player_id);
          if (!p) continue;
          slot.player_name = p.name;
          slot.player_team_id = p.team_id;
          slot.player_team_name = p.team_name || slot.player_team_name;
          slot.goals = p.goals || 0;
          slot.assists = p.assists || 0;
          slot.mvps = p.mvps || 0;
          slot.points = p.overall_points || 0;
        }
      }
    } else if (key === 'golden_boot') {
      candidates = topScorers;
      topCandidate = topScorers.length > 0 ? topScorers[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    } else if (key === 'best_playmaker') {
      candidates = topAssists;
      topCandidate = topAssists.length > 0 ? topAssists[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    } else if (key === 'best_gk') {
      candidates = bestGoalkeepers;
      topCandidate = bestGoalkeepers.length > 0 ? bestGoalkeepers[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    } else if (key === 'most_clean_sheets') {
      candidates = cleanSheetsLeaderboard;
      topCandidate = cleanSheetsLeaderboard.length > 0 ? cleanSheetsLeaderboard[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    } else if (key === 'most_mvps') {
      candidates = topMVPs;
      topCandidate = topMVPs.length > 0 ? topMVPs[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    } else if (key === 'most_ga') {
      candidates = topContributions;
      topCandidate = topContributions.length > 0 ? topContributions[0].player : null;
      winner = selectionMode === 'manual' && manualWinnerId
        ? playersWithStats.find((p) => p.id === manualWinnerId) || null
        : topCandidate;
    }

    let status: AwardStatus = 'not_started';
    if (isRevealed) {
      status = 'published';
    } else if (isLocked) {
      status = 'locked';
    } else if (winner || (key === 'tott' && dataJson)) {
      status = 'ready';
    } else if (matchesPlayed > 0) {
      status = 'in_progress';
    }

    // Assign official prestige badges when revealed
    if (isRevealed && winner) {
      if (!winner.nicknames) winner.nicknames = [];
      if (key === 'pot' && !winner.nicknames.some((n) => n.title.includes('PLAYER OF THE TOURNAMENT'))) {
        winner.nicknames.unshift({
          title: '👑 PLAYER OF THE TOURNAMENT',
          subtitle: 'Official Golden Ball Winner 2026',
          color: 'amber',
          icon: 'Crown',
        });
      } else if (key === 'golden_boot' && !winner.nicknames.some((n) => n.title.includes('GOLDEN BOOT'))) {
        winner.nicknames.unshift({
          title: '👟 GOLDEN BOOT',
          subtitle: `Top Goalscorer (${winner.goals || 0} Goals)`,
          color: 'amber',
          icon: 'Flame',
        });
      } else if (key === 'best_playmaker' && !winner.nicknames.some((n) => n.title.includes('BEST PLAYMAKER'))) {
        winner.nicknames.unshift({
          title: '🎯 BEST PLAYMAKER',
          subtitle: `Assist King (${winner.assists || 0} Assists)`,
          color: 'emerald',
          icon: 'Award',
        });
      } else if (key === 'best_gk' && !winner.nicknames.some((n) => n.title.includes('BEST GOALKEEPER'))) {
        winner.nicknames.unshift({
          title: '🧤 BEST GOALKEEPER',
          subtitle: 'Golden Glove Award Winner',
          color: 'blue',
          icon: 'Shield',
        });
      } else if (key === 'most_clean_sheets' && !winner.nicknames.some((n) => n.title.includes('MOST CLEAN SHEETS'))) {
        winner.nicknames.unshift({
          title: '🧱 MOST CLEAN SHEETS',
          subtitle: `Tournament Defensive Wall (${winner.clean_sheets || 0} Clean Sheets)`,
          color: 'emerald',
          icon: 'Shield',
        });
      } else if (key === 'most_mvps' && !winner.nicknames.some((n) => n.title.includes('TOURNAMENT KINGPIN'))) {
        winner.nicknames.unshift({
          title: '⭐ TOURNAMENT KINGPIN',
          subtitle: `Most MVP Awards (${winner.mvps || 0} MVPs)`,
          color: 'purple',
          icon: 'Star',
        });
      } else if (key === 'most_ga' && !winner.nicknames.some((n) => n.title.includes('MOST G/A'))) {
        winner.nicknames.unshift({
          title: '🔥 MOST G/A',
          subtitle: `Most Goal Contributions (${(winner.goals || 0) + (winner.assists || 0)} G/A)`,
          color: 'amber',
          icon: 'Flame',
        });
      }
    }

    if (isRevealed && key === 'tott' && dataJson) {
      const tottPlayerIds = new Set([
        ...(dataJson.starters || []).map((p: any) => p.player_id),
        ...(dataJson.substitutes || []).map((p: any) => p.player_id),
      ]);
      playersWithStats.forEach((p) => {
        if (tottPlayerIds.has(p.id)) {
          if (!p.nicknames) p.nicknames = [];
          if (!p.nicknames.some((n) => n.title.includes('TEAM OF THE TOURNAMENT'))) {
            p.nicknames.push({
              title: '⭐ TEAM OF THE TOURNAMENT',
              subtitle: 'Official Best 7 Selection',
              color: 'emerald',
              icon: 'Star',
            });
          }
        }
      });
    }

    // Public Privacy: Never leak unpublished winners, candidates or rankings
    const publicWinner = (isRevealed || options?.isAdmin) ? winner : null;
    const publicDataJson = (isRevealed || options?.isAdmin) ? dataJson : null;
    const publicCandidates = options?.isAdmin ? candidates : [];
    const publicTopCandidate = options?.isAdmin ? topCandidate : null;

    awardItems.push({
      award_key: key,
      title: meta.title,
      subtitle: meta.subtitle,
      winner_player_id: options?.isAdmin ? (winner ? winner.id : null) : (isRevealed && winner ? winner.id : null),
      winner: publicWinner,
      selection_mode: selectionMode,
      is_locked: isLocked,
      is_revealed: isRevealed,
      revealed_at: row.revealed_at || null,
      status,
      data_json: publicDataJson,
      candidates: publicCandidates,
      top_candidate: publicTopCandidate,
    });
  }

  const getAwardItem = (key: AwardKey) => awardItems.find((a) => a.award_key === key)!;
  const potItem = getAwardItem('pot');
  const tottItem = getAwardItem('tott');
  const gbItem = getAwardItem('golden_boot');
  const bpItem = getAwardItem('best_playmaker');
  const bgkItem = getAwardItem('best_gk');
  const mcsItem = getAwardItem('most_clean_sheets');
  const mmvpItem = getAwardItem('most_mvps');
  const mgaItem = getAwardItem('most_ga');

  // Once the Best Goalkeeper award is revealed, its winner heads the goalkeeper table
  // (the statistics themselves are unchanged). Before the reveal the order gives nothing away.
  if (bgkItem?.is_revealed && bgkItem.winner) {
    const winnerId = bgkItem.winner.id;
    const idx = bestGoalkeepers.findIndex((r) => r.player.id === winnerId);
    const rows = idx >= 0 ? bestGoalkeepers.splice(idx, 1) : [];
    if (rows.length) {
      bestGoalkeepers.unshift(rows[0]);
      bestGoalkeepers.forEach((r, i) => (r.rank = i + 1));
    }
  }

  // Same for Player of the Tournament: once revealed, its winner heads the ranking.
  if (potItem?.is_revealed && potItem.winner) {
    const winnerId = potItem.winner.id;
    const idx = playerOfTheTournament.findIndex((r) => r.player.id === winnerId);
    const rows = idx >= 0 ? playerOfTheTournament.splice(idx, 1) : [];
    if (rows.length) {
      playerOfTheTournament.unshift(rows[0]);
      playerOfTheTournament.forEach((r, i) => (r.rank = i + 1));
    }
  }

  const awards: TournamentAwardsState = {
    awards_list: awardItems,

    pot_revealed: potItem.is_revealed,
    pot_revealed_at: potItem.revealed_at,
    pot_winner: potItem.winner,
    pot_mode: potItem.selection_mode,
    pot_locked: potItem.is_locked,

    tott_revealed: tottItem.is_revealed,
    tott_revealed_at: tottItem.revealed_at,
    tott_data: tottItem.data_json,

    golden_boot_revealed: gbItem.is_revealed,
    golden_boot_winner: gbItem.winner,

    best_playmaker_revealed: bpItem.is_revealed,
    best_playmaker_winner: bpItem.winner,

    best_gk_revealed: bgkItem.is_revealed,
    best_gk_winner: bgkItem.winner,

    most_clean_sheets_revealed: mcsItem.is_revealed,
    most_clean_sheets_winner: mcsItem.winner,

    most_mvps_revealed: mmvpItem.is_revealed,
    most_mvps_winner: mmvpItem.winner,

    most_ga_revealed: mgaItem.is_revealed,
    most_ga_winner: mgaItem.winner,

    weights: customWeights,
    min_appearances: minAppearances,
  };

  return {
    teams,
    players: playersWithStats,
    matches,
    rules,
    settings,
    standings,
    best_second,
    top_scorers: topScorers,
    top_assists: topAssists,
    top_mvps: topMVPs,
    best_goalkeepers: bestGoalkeepers,
    clean_sheets_leaderboard: cleanSheetsLeaderboard,
    player_of_tournament: (options?.isAdmin || potItem.is_revealed) ? playerOfTheTournament : [],
    awards,
    yellow_cards: yellowCards,
    red_cards: redCards,
    summary: {
      total_teams: teams.length,
      matches_played: matchesPlayed,
      matches_remaining: matchesRemaining,
      total_goals: totalGoals,
      current_stage: settings.current_stage || 'Group Stage',
      next_match: nextMatch,
      discrepancy_resolved: settings.discrepancy_resolved === 'true',
    },
  };
}

export function updateMatchSchedule(
  matchId: number,
  scheduledTime: string,
  venue: string = 'Terrain ENSCS',
  adminUsername: string = 'MAHDIDHMN'
) {
  const match = db.prepare(`
    SELECT m.*, ht.name as home_name, at.name as away_name
    FROM matches m
    LEFT JOIN teams ht ON m.home_team_id = ht.id
    LEFT JOIN teams at ON m.away_team_id = at.id
    WHERE m.id = ?
  `).get(matchId) as any;

  if (!match) throw new Error('Match not found');

  db.prepare(`
    UPDATE matches
    SET scheduled_time = ?,
        is_time_set = 1,
        venue = COALESCE(?, venue)
    WHERE id = ?
  `).run(scheduledTime, venue, matchId);

  logActivity(
    'SCHEDULE_MATCH',
    `Scheduled match: ${match.home_name || 'TBD'} vs ${match.away_name || 'TBD'} for ${scheduledTime}`,
    adminUsername
  );
}

export function updateMatchResult(
  matchId: number,
  data: {
    home_score: number | null;
    away_score: number | null;
    home_penalties?: number | null;
    away_penalties?: number | null;
    status: string;
    winner_team_id?: number | null;
    mvp_player_id?: number | null;
    mvp_mode?: 'auto' | 'manual' | null;
    mvp_score?: number | null;
    possession_home?: number | null;
    possession_away?: number | null;
    shots_home?: number | null;
    shots_away?: number | null;
    shots_on_target_home?: number | null;
    shots_on_target_away?: number | null;
    fouls_home?: number | null;
    fouls_away?: number | null;
    // Goalkeepers, saves and guests. `undefined` keeps what is already stored.
    home_gk_id?: number | null;
    away_gk_id?: number | null;
    home_saves?: number;
    away_saves?: number;
    home_pen_saves?: number;
    away_pen_saves?: number;
    guests?: { player_id: number; team_id: number }[];
    shootout?: { team_id: number; player_id?: number | null; result: string }[];
    events: Array<{
      player_id: number;
      team_id: number;
      event_type: 'goal' | 'assist' | 'yellow_card' | 'red_card';
      sub_type?: 'normal' | 'penalty' | 'own_goal' | null;
      minute?: number | null;
      detail?: string | null;
      assister_id?: number | null;
    }>;
  },
  adminUsername: string
) {
  const match = db.prepare(`
    SELECT m.*, ht.name as home_name, at.name as away_name
    FROM matches m
    LEFT JOIN teams ht ON m.home_team_id = ht.id
    LEFT JOIN teams at ON m.away_team_id = at.id
    WHERE m.id = ?
  `).get(matchId) as any;

  if (!match) throw new Error('Match not found');

  // Guests must be real players, on one of the two sides, and not already in that side's squad.
  const cleanGuests = (list: { player_id: number; team_id: number }[]) => {
    const seen = new Set<number>();
    const out: { player_id: number; team_id: number }[] = [];
    const findPlayer = db.prepare('SELECT id, team_id FROM players WHERE id = ?');
    for (const g of list) {
      const playerId = Number(g.player_id);
      const teamId = Number(g.team_id);
      if (!playerId || seen.has(playerId)) continue;
      if (teamId !== match.home_team_id && teamId !== match.away_team_id) continue;
      const row = findPlayer.get(playerId) as { id: number; team_id: number } | undefined;
      if (!row || row.team_id === match.home_team_id || row.team_id === match.away_team_id) continue;
      seen.add(playerId);
      out.push({ player_id: playerId, team_id: teamId });
    }
    return out;
  };

  const previousGuests = getMatchGuests(match);
  const guests = data.guests !== undefined ? cleanGuests(data.guests) : previousGuests;
  const guestIds = guests.map((g) => g.player_id);

  // A keeper must belong to that side (squad member or guest of that side); otherwise fall back to the team default.
  const validKeeper = (gkId: number | null | undefined, teamId: number): number | null => {
    if (!gkId) return null;
    if (guests.some((g) => g.player_id === gkId && g.team_id === teamId)) return gkId;
    const row = db.prepare('SELECT team_id FROM players WHERE id = ?').get(gkId) as { team_id: number } | undefined;
    return row && row.team_id === teamId ? gkId : null;
  };
  const homeGkId = validKeeper(data.home_gk_id !== undefined ? data.home_gk_id : match.home_gk_id, match.home_team_id);
  const awayGkId = validKeeper(data.away_gk_id !== undefined ? data.away_gk_id : match.away_gk_id, match.away_team_id);
  const count = (next: number | undefined, current: unknown) =>
    Math.max(0, Math.min(999, Math.round(Number(next !== undefined ? next : current) || 0)));
  const homeSaves = count(data.home_saves, match.home_saves);
  const awaySaves = count(data.away_saves, match.away_saves);
  const homePenSaves = count(data.home_pen_saves, match.home_pen_saves);
  const awayPenSaves = count(data.away_pen_saves, match.away_pen_saves);

  // Shootout kicks: only for the two sides, with a known outcome, at most 60 kicks.
  const shootout =
    data.shootout !== undefined
      ? data.shootout
          .filter(
            (k) =>
              k &&
              (Number(k.team_id) === match.home_team_id || Number(k.team_id) === match.away_team_id) &&
              ['scored', 'missed', 'saved'].includes(k.result)
          )
          .slice(0, 60)
          .map((k) => ({
            team_id: Number(k.team_id),
            player_id: k.player_id ? Number(k.player_id) : null,
            result: k.result as 'scored' | 'missed' | 'saved',
          }))
      : getShootout(match);

  // A forfeit stays a forfeit while the match stays finished. Goals or a different score
  // can never be added to it by accident (that once turned a forfeit into a "played"
  // match and gave its keeper a clean sheet). To record a real match instead, the admin
  // first sets it back to Upcoming, which clears the forfeit.
  const keepForfeit = Boolean(match.forfeit_team_id && data.status === 'finished');
  if (
    keepForfeit &&
    (data.home_score !== match.home_score || data.away_score !== match.away_score || (data.events || []).length > 0)
  ) {
    throw new Error(
      'This match was awarded by forfeit, so goals and scores cannot be added. To record it as a played match, set its status to Upcoming, save, then enter the real result.'
    );
  }

  // Remember when the match was finished: the fans' MVP vote opens from that moment.
  const finishedAt =
    data.status === 'finished' ? (match.status === 'finished' && match.finished_at ? match.finished_at : Date.now()) : null;

  const transaction = db.transaction(() => {
    let finalMvpPlayerId = data.mvp_player_id !== undefined ? data.mvp_player_id : match.mvp_player_id;
    let finalMvpScore = data.mvp_score !== undefined ? data.mvp_score : match.mvp_score;
    const mvpMode = data.mvp_mode || match.mvp_mode || 'auto';

    // Calculate Automatic MVP if in auto mode
    if (mvpMode === 'auto' && (data.status === 'finished' || data.status === 'live')) {
      const matchObj: Match = {
        ...match,
        home_score: data.home_score,
        away_score: data.away_score,
        home_penalties: data.home_penalties,
        away_penalties: data.away_penalties,
        status: data.status as any,
        winner_team_id: data.winner_team_id,
        home_gk_id: homeGkId,
        away_gk_id: awayGkId,
        home_saves: homeSaves,
        away_saves: awaySaves,
        home_pen_saves: homePenSaves,
        away_pen_saves: awayPenSaves,
        guests,
        shootout,
      };

      // Both squads plus this match's guests
      const squadPlayers = db.prepare('SELECT * FROM players WHERE team_id IN (?, ?)').all(
        match.home_team_id,
        match.away_team_id
      ) as Player[];
      const guestPlayers = guestIds.length
        ? (db
            .prepare(`SELECT * FROM players WHERE id IN (${guestIds.map(() => '?').join(',')})`)
            .all(...guestIds) as Player[])
        : [];
      const matchPlayers = [...squadPlayers, ...guestPlayers];

      const formattedEvents: MatchEvent[] = (data.events || []).map((e, idx) => ({
        id: idx + 1,
        match_id: matchId,
        team_id: e.team_id,
        player_id: e.player_id,
        event_type: e.event_type,
        sub_type: e.sub_type || 'normal',
        minute: e.minute,
        detail: e.detail,
        assister_id: e.assister_id,
      }));

      const mvpRes = calculateMatchMVP(matchObj, matchPlayers, formattedEvents);
      finalMvpPlayerId = mvpRes.mvpPlayerId;
      finalMvpScore = mvpRes.mvpScore;
    }

    // 1. Update Match record
    db.prepare(`
      UPDATE matches
      SET home_score = ?,
          away_score = ?,
          home_penalties = ?,
          away_penalties = ?,
          status = ?,
          winner_team_id = ?,
          mvp_player_id = ?,
          mvp_mode = ?,
          mvp_score = ?,
          possession_home = ?,
          possession_away = ?,
          shots_home = ?,
          shots_away = ?,
          shots_on_target_home = ?,
          shots_on_target_away = ?,
          fouls_home = ?,
          fouls_away = ?,
          home_gk_id = ?,
          away_gk_id = ?,
          home_saves = ?,
          away_saves = ?,
          home_pen_saves = ?,
          away_pen_saves = ?,
          guests_json = ?,
          shootout_json = ?,
          finished_at = ?,
          forfeit_team_id = ?,
          forfeit_both = ?
      WHERE id = ?
    `).run(
      data.home_score,
      data.away_score,
      data.home_penalties || null,
      data.away_penalties || null,
      data.status,
      data.winner_team_id || null,
      finalMvpPlayerId || null,
      mvpMode,
      finalMvpScore || null,
      data.possession_home !== undefined && data.possession_home !== null ? Number(data.possession_home) : null,
      data.possession_away !== undefined && data.possession_away !== null ? Number(data.possession_away) : null,
      data.shots_home !== undefined && data.shots_home !== null ? Number(data.shots_home) : null,
      data.shots_away !== undefined && data.shots_away !== null ? Number(data.shots_away) : null,
      data.shots_on_target_home !== undefined && data.shots_on_target_home !== null ? Number(data.shots_on_target_home) : null,
      data.shots_on_target_away !== undefined && data.shots_on_target_away !== null ? Number(data.shots_on_target_away) : null,
      data.fouls_home !== undefined && data.fouls_home !== null ? Number(data.fouls_home) : null,
      data.fouls_away !== undefined && data.fouls_away !== null ? Number(data.fouls_away) : null,
      homeGkId,
      awayGkId,
      homeSaves,
      awaySaves,
      homePenSaves,
      awayPenSaves,
      guests.length > 0 ? JSON.stringify(guests) : null,
      shootout.length > 0 ? JSON.stringify(shootout) : null,
      finishedAt,
      keepForfeit ? match.forfeit_team_id : null,
      keepForfeit && match.forfeit_both ? 1 : 0,
      matchId
    );

    // 2. Clear old events for this match
    db.prepare('DELETE FROM match_events WHERE match_id = ?').run(matchId);

    // 3. Insert new events
    if (data.events && data.events.length > 0) {
      const insertEvent = db.prepare(`
        INSERT INTO match_events (match_id, team_id, player_id, event_type, sub_type, minute, detail, assister_id)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `);

      for (const ev of data.events) {
        insertEvent.run(
          matchId,
          ev.team_id,
          ev.player_id,
          ev.event_type,
          ev.sub_type || 'normal',
          ev.minute || null,
          ev.detail || null,
          ev.assister_id || null
        );
      }
    }

    // 4. If this is a semi-final that just finished, check if we can populate Final or 3rd Place!
    if (match.stage === 'semi_final' && data.status === 'finished') {
      checkAndAdvanceKnockout();
    }

    // 5. Activity log
    logActivity(
      'UPDATE_MATCH_RESULT',
      `Result and events entered for ${match.home_name || 'TBD'} vs ${match.away_name || 'TBD'}: ${data.home_score ?? 0} - ${data.away_score ?? 0} (${data.status}) [MVP: #${finalMvpPlayerId || 'None'} / ${mvpMode}]`,
      adminUsername
    );
  });

  transaction();

  // Last group result in: set up the runner-up playoff straight away.
  if (match.stage === 'group' && data.status === 'finished') ensureRunnerUpPlayoff(adminUsername);
}

/**
 * Awards a match by forfeit: the team that did not show up loses 0-N (N = 5 or 10).
 * The match is finished with no goals, cards or Man of the Match, and it does
 * not count as an appearance or a clean sheet for anyone. Standings do count it.
 */
export function recordForfeit(matchId: number, forfeitTeamId: number, goals: number, adminUsername: string) {
  const match = db
    .prepare(
      `SELECT m.*, ht.name as home_name, at.name as away_name
       FROM matches m
       LEFT JOIN teams ht ON m.home_team_id = ht.id
       LEFT JOIN teams at ON m.away_team_id = at.id
       WHERE m.id = ?`
    )
    .get(matchId) as any;

  if (!match) return { success: false as const, error: 'Match not found' };
  if (!match.home_team_id || !match.away_team_id) {
    return { success: false as const, error: 'Both teams must be known before a forfeit can be recorded' };
  }
  // forfeitTeamId = -1 means neither team showed up: a loss for both, 0-0, no points.
  const both = forfeitTeamId === -1;
  if (!both && forfeitTeamId !== match.home_team_id && forfeitTeamId !== match.away_team_id) {
    return { success: false as const, error: 'Choose which team did not show up' };
  }
  if (both && match.stage !== 'group') {
    return { success: false as const, error: 'A knockout match needs a winner: choose the team that did not show up' };
  }
  if (!both && goals !== 5 && goals !== 10) {
    return { success: false as const, error: 'The forfeit score must be 5-0 or 10-0' };
  }

  const homeForfeits = both || forfeitTeamId === match.home_team_id;
  const homeScore = both ? 0 : homeForfeits ? 0 : goals;
  const awayScore = both ? 0 : homeForfeits ? goals : 0;
  const winnerId = both ? null : homeForfeits ? match.away_team_id : match.home_team_id;
  const loserName = both ? 'neither team' : homeForfeits ? match.home_name : match.away_name;
  const storedForfeitTeam = both ? match.home_team_id : forfeitTeamId;

  db.transaction(() => {
    db.prepare('DELETE FROM match_events WHERE match_id = ?').run(matchId);
    db.prepare(
      `UPDATE matches SET
         home_score = ?, away_score = ?, home_penalties = NULL, away_penalties = NULL,
         status = 'finished', winner_team_id = ?,
         mvp_player_id = NULL, mvp_mode = 'manual', mvp_score = NULL,
         forfeit_team_id = ?, forfeit_both = ?, finished_at = ?,
         clock_running = 0, clock_started_at = NULL, clock_accumulated_ms = 0, clock_period = NULL,
         home_gk_id = NULL, away_gk_id = NULL,
         home_saves = 0, away_saves = 0, home_pen_saves = 0, away_pen_saves = 0,
         guests_json = NULL, shootout_json = NULL
       WHERE id = ?`
    ).run(homeScore, awayScore, winnerId, storedForfeitTeam, both ? 1 : 0, Date.now(), matchId);

    if (match.stage === 'semi_final') checkAndAdvanceKnockout();

    logActivity(
      'FORFEIT',
      `${match.home_name} vs ${match.away_name}: ${loserName} did not show up, awarded ${homeScore} - ${awayScore}`,
      adminUsername
    );
  })();

  if (match.stage === 'group') ensureRunnerUpPlayoff(adminUsername);

  return {
    success: true as const,
    home_score: homeScore,
    away_score: awayScore,
    forfeit_team_id: storedForfeitTeam,
    forfeit_both: both,
  };
}

/**
 * Re-runs the automatic Man of the Match formula on every finished match whose
 * MVP is in automatic mode (manual picks are never touched). With apply = false
 * it only reports what would change.
 */
export function recalculateAutoMvps(apply: boolean, adminUsername: string) {
  const data = getFullTournamentData({ isAdmin: true });
  const changes: {
    match_id: number;
    fixture: string;
    from: string | null;
    to: string | null;
    from_score: number | null;
    to_score: number;
  }[] = [];
  let checked = 0;
  let manual = 0;

  const update = db.prepare('UPDATE matches SET mvp_player_id = ?, mvp_score = ? WHERE id = ?');
  const run = db.transaction(() => {
    for (const m of data.matches) {
      if (m.status !== 'finished') continue;
      if (m.mvp_mode === 'manual') {
        manual++;
        continue;
      }
      checked++;
      // Use the exact keeper of each side (the match's own, else the team's usual one).
      const withKeepers: Match = {
        ...m,
        home_gk_id: getMatchGoalkeeperId(m, 'home', data.players, data.teams),
        away_gk_id: getMatchGoalkeeperId(m, 'away', data.players, data.teams),
      };
      const result = calculateMatchMVP(withKeepers, data.players, m.events || []);
      const newId = result.mvpPlayerId;
      const newScore = result.mvpScore;
      if (newId !== (m.mvp_player_id || null) || newScore !== (m.mvp_score ?? null)) {
        if (newId !== (m.mvp_player_id || null)) {
          changes.push({
            match_id: m.id,
            fixture: `${m.home_team_name} ${m.home_score}-${m.away_score} ${m.away_team_name}`,
            from: m.mvp_player_name || null,
            to: data.players.find((p) => p.id === newId)?.name || null,
            from_score: m.mvp_score ?? null,
            to_score: newScore,
          });
        }
        if (apply) update.run(newId, newScore || null, m.id);
      }
    }
  });
  run();

  if (apply) {
    logActivity(
      'RECALCULATE_MVP',
      `Recalculated automatic Man of the Match for ${checked} match(es): ${changes.length} changed`,
      adminUsername
    );
  }
  return { checked, manual_skipped: manual, changes, applied: apply };
}

/**
 * Checks finished semi-finals and places winners in Final, losers in 3rd place match
 */
export function checkAndAdvanceKnockout() {
  const sfMatches = db.prepare(`
    SELECT * FROM matches WHERE stage = 'semi_final' ORDER BY id ASC
  `).all() as any[];

  if (sfMatches.length >= 2 && sfMatches[0].status === 'finished' && sfMatches[1].status === 'finished') {
    const getWinnerAndLoser = (m: any) => {
      let winnerId = m.winner_team_id;
      let loserId = null;
      if (!winnerId) {
        if (m.home_score > m.away_score) {
          winnerId = m.home_team_id;
          loserId = m.away_team_id;
        } else if (m.away_score > m.home_score) {
          winnerId = m.away_team_id;
          loserId = m.home_team_id;
        } else if ((m.home_penalties || 0) > (m.away_penalties || 0)) {
          winnerId = m.home_team_id;
          loserId = m.away_team_id;
        } else {
          winnerId = m.away_team_id;
          loserId = m.home_team_id;
        }
      } else {
        loserId = winnerId === m.home_team_id ? m.away_team_id : m.home_team_id;
      }
      return { winnerId, loserId };
    };

    const sf1 = getWinnerAndLoser(sfMatches[0]);
    const sf2 = getWinnerAndLoser(sfMatches[1]);

    // Update Final
    const finalMatch = db.prepare(`SELECT id FROM matches WHERE stage = 'final' LIMIT 1`).get() as any;
    if (finalMatch) {
      db.prepare(`UPDATE matches SET home_team_id = ?, away_team_id = ? WHERE id = ?`).run(
        sf1.winnerId,
        sf2.winnerId,
        finalMatch.id
      );
    }

    // Update 3rd Place Match
    const thirdMatch = db.prepare(`SELECT id FROM matches WHERE stage = 'third_place' LIMIT 1`).get() as any;
    if (thirdMatch) {
      db.prepare(`UPDATE matches SET home_team_id = ?, away_team_id = ? WHERE id = ?`).run(
        sf1.loserId,
        sf2.loserId,
        thirdMatch.id
      );
    }
  }
}

/** Group matches still to be played (anything not finished, cancelled included). */
export function unfinishedGroupMatches(): number {
  return (
    db.prepare(`SELECT count(*) AS c FROM matches WHERE stage = 'group' AND status != 'finished'`).get() as { c: number }
  ).c;
}

/** Winner of a finished knockout-style match (penalties decide a draw), or null. */
function winnerOf(m: any): number | null {
  if (!m || m.status !== 'finished' || !m.home_team_id || !m.away_team_id) return null;
  if (m.winner_team_id) return m.winner_team_id;
  if (m.home_score > m.away_score) return m.home_team_id;
  if (m.away_score > m.home_score) return m.away_team_id;
  if (m.home_penalties != null && m.away_penalties != null && m.home_penalties !== m.away_penalties) {
    return m.home_penalties > m.away_penalties ? m.home_team_id : m.away_team_id;
  }
  return null;
}

/**
 * Knockout stage, as in the rules:
 *  1. Nothing happens until every group match is finished.
 *  2. Then the 2nd-place playoff is set up: the two best runners-up play for the 4th semi-final place.
 *  3. Once that playoff is finished, the 3 group winners and the playoff winner are drawn at
 *     random into Semi-Final 1 and Semi-Final 2.
 * The same button does step 2, then step 3; it refuses anything out of order.
 */
export function autoPopulateKnockoutStage(adminUsername: string) {
  const remaining = unfinishedGroupMatches();
  if (remaining > 0) {
    throw new Error(
      `The group stage is not finished: ${remaining} group match${remaining === 1 ? '' : 'es'} still to play. The knockout stage opens when every group match is finished.`
    );
  }

  const fullData = getFullTournamentData();
  const groupA = fullData.standings.A;
  const groupB = fullData.standings.B;
  const groupC = fullData.standings.C;
  const bestSecond = fullData.best_second;

  if (!groupA.length || !groupB.length || !groupC.length || bestSecond.length < 2) {
    throw new Error('Group standings are incomplete.');
  }

  const sfMatches = db.prepare(`SELECT * FROM matches WHERE stage = 'semi_final' ORDER BY id ASC`).all() as any[];
  if (sfMatches.length < 2) {
    throw new Error('Semi-final fixtures are missing.');
  }
  if (sfMatches.some((m) => m.status !== 'upcoming' || m.home_team_id || m.away_team_id)) {
    throw new Error('The semi-finals are already drawn. Reset the knockout stage first to draw again.');
  }

  // Step 2: the 2nd-place playoff
  let playoff = db.prepare(`SELECT * FROM matches WHERE stage = 'playoff' ORDER BY id LIMIT 1`).get() as any;
  if (!playoff || !playoff.home_team_id || !playoff.away_team_id) {
    const home = bestSecond[0].team_id;
    const away = bestSecond[1].team_id;
    if (playoff) {
      db.prepare(`UPDATE matches SET home_team_id = ?, away_team_id = ? WHERE id = ?`).run(home, away, playoff.id);
    } else {
      db.prepare(
        `INSERT INTO matches (stage, group_id, matchday, home_team_id, away_team_id, status, scheduled_time, is_time_set, venue)
         VALUES ('playoff', NULL, NULL, ?, ?, 'upcoming', ?, 0, 'Terrain ENSCS')`
      ).run(home, away, new Date().toISOString().slice(0, 10) + 'T18:30:00');
    }
    db.prepare(`UPDATE tournament_settings SET value = 'Runner-up Playoff' WHERE key = 'current_stage'`).run();
    logActivity(
      'KNOCKOUT_PLAYOFF',
      `2nd-place playoff set: ${bestSecond[0].team_name} vs ${bestSecond[1].team_name} (winner takes the 4th semi-final place)`,
      adminUsername
    );
    return {
      success: true,
      step: 'playoff',
      message: `2nd-place playoff created: ${bestSecond[0].team_name} vs ${bestSecond[1].team_name}. Set its date, play it, then press the button again for the semi-final draw.`,
    };
  }

  const team4th = winnerOf(playoff);
  if (!team4th) {
    throw new Error('The 2nd-place playoff has not been won yet. Finish it (penalties decide a draw) before the semi-final draw.');
  }

  const team1A = groupA[0].team_id;
  const team1B = groupB[0].team_id;
  const team1C = groupC[0].team_id;

  // Random Draw: Shuffle the 4 qualified teams (Fisher-Yates shuffle)
  const pool = [team1A, team1B, team1C, team4th];
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }

  // SF1: Drawn Team 1 vs Drawn Team 2
  // SF2: Drawn Team 3 vs Drawn Team 4
  db.prepare(`UPDATE matches SET home_team_id = ?, away_team_id = ? WHERE id = ?`).run(
    pool[0],
    pool[1],
    sfMatches[0].id
  );

  db.prepare(`UPDATE matches SET home_team_id = ?, away_team_id = ? WHERE id = ?`).run(
    pool[2],
    pool[3],
    sfMatches[1].id
  );

  db.prepare(`UPDATE tournament_settings SET value = 'Knockout Stage' WHERE key = 'current_stage'`).run();

  const name = (id: number) =>
    (db.prepare('SELECT name FROM teams WHERE id = ?').get(id) as { name: string } | undefined)?.name || `#${id}`;
  logActivity(
    'AUTO_POPULATE_KNOCKOUT',
    `Random draw for the semi-finals: ${name(pool[0])} vs ${name(pool[1])}, ${name(pool[2])} vs ${name(pool[3])}`,
    adminUsername
  );

  return {
    success: true,
    step: 'draw',
    message: `Semi-finals drawn: ${name(pool[0])} vs ${name(pool[1])} and ${name(pool[2])} vs ${name(pool[3])}.`,
  };
}

/**
 * Grand Final OSPF 10-8 PVC, with the goals announced by the organisers. The other
 * 5 OSPF goals and 2 PVC goals were not announced: the score is set to 10-8 and
 * those goals can be added later in the Match Center. Runs once (marker in the
 * settings), only while the final is still unplayed, through the normal result
 * path so the Man of the Match and every stat are computed as usual.
 */
export function recordGrandFinalOnce() {
  const MARKER = 'datafix_grand_final_ospf_pvc_v1';
  try {
    if (db.prepare('SELECT 1 FROM tournament_settings WHERE key = ?').get(MARKER)) return;
    const teamId = (name: string) =>
      (db.prepare('SELECT id FROM teams WHERE name = ?').get(name) as { id: number } | undefined)?.id;
    const ospf = teamId('OSPF');
    const pvc = teamId('PVC');
    const final = db.prepare(`SELECT * FROM matches WHERE stage = 'final' LIMIT 1`).get() as any;
    const done = () =>
      db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)').run(MARKER, 'done');
    if (!ospf || !pvc || !final) return;
    const hasEvents = db.prepare('SELECT 1 FROM match_events WHERE match_id = ?').get(final.id);
    if (final.status === 'finished' || hasEvents || final.home_team_id !== ospf || final.away_team_id !== pvc) {
      done(); // already recorded (or changed by hand): never overwrite it
      return;
    }
    const pid = (name: string, team: number) =>
      (db.prepare('SELECT id FROM players WHERE name = ? AND team_id = ?').get(name, team) as { id: number } | undefined)
        ?.id;
    const p = {
      larbi: pid('Larbi Ibrahim', ospf),
      boudjella: pid('Boudjella Mohammed Amine', ospf),
      zaidi: pid('Zaidi Taha Amine', ospf),
      oussama: pid('Oussama Meraihai', ospf),
      hocine: pid('Ait Amer Meziane Hocine', ospf),
      bouguedah: pid('Bouguedah Amine', pvc),
      toubi: pid('Toubi Nizar', pvc),
      laabidi: pid('Laabidi Achref', pvc),
    };
    if (Object.values(p).some((v) => !v)) {
      console.error('[final] a player of the announced goals was not found; final not recorded');
      return;
    }
    const goal = (minute: number, team: number, player: number, assister: number | null, sub: 'normal' | 'own_goal' = 'normal') => ({
      event_type: 'goal' as const,
      sub_type: sub,
      minute,
      team_id: team,
      player_id: player,
      assister_id: assister,
    });
    const events = [
      // PVC (whole match). An own goal is stored with the scorer's own team (OSPF) and counts for PVC.
      goal(7, pvc, p.bouguedah!, p.laabidi!),
      goal(15, pvc, p.toubi!, p.laabidi!),
      goal(22, pvc, p.bouguedah!, p.laabidi!),
      goal(28, ospf, p.hocine!, null, 'own_goal'),
      goal(44, pvc, p.toubi!, p.laabidi!),
      goal(51, pvc, p.bouguedah!, p.laabidi!),
      // OSPF (second half): Larbi's two goals back to back, no OSPF goal in between
      goal(34, ospf, p.larbi!, null),
      goal(36, ospf, p.larbi!, null),
      goal(41, ospf, p.boudjella!, p.zaidi!),
      goal(48, ospf, p.zaidi!, p.larbi!),
      goal(55, ospf, p.oussama!, p.larbi!),
    ];
    updateMatchResult(
      final.id,
      { home_score: 10, away_score: 8, status: 'finished', winner_team_id: ospf, mvp_mode: 'auto', events },
      'system'
    );
    db.prepare(
      `UPDATE matches SET clock_running = 0, clock_started_at = NULL, clock_accumulated_ms = 0, clock_period = NULL WHERE id = ?`
    ).run(final.id);
    db.prepare(`UPDATE tournament_settings SET value = 'Champions: OSPF' WHERE key = 'current_stage'`).run();
    done();
    logActivity('UPDATE_MATCH_RESULT', 'Grand Final recorded: OSPF 10 - 8 PVC (OSPF champions)', 'system');
  } catch (err) {
    console.error('[final] could not record the Grand Final:', err);
  }
}

/**
 * Organiser decision: Reffas Chouaib (OSPF goalkeeper) is Man of the Match of the
 * Grand Final. Stored as a manual pick so "Recalculate Man of the Match" and later
 * edits of the final keep it. Runs once.
 */
export function setFinalMvpChouaibOnce() {
  const MARKER = 'datafix_final_mvp_chouaib_v1';
  try {
    if (db.prepare('SELECT 1 FROM tournament_settings WHERE key = ?').get(MARKER)) return;
    const final = db.prepare(`SELECT id, status, home_team_id, away_team_id FROM matches WHERE stage = 'final' LIMIT 1`).get() as
      | { id: number; status: string; home_team_id: number; away_team_id: number }
      | undefined;
    const chouaib = db.prepare(`SELECT id, team_id FROM players WHERE name = 'Reffas Chouaib'`).get() as
      | { id: number; team_id: number }
      | undefined;
    if (!final || final.status !== 'finished' || !chouaib) return; // try again at the next start
    if (chouaib.team_id !== final.home_team_id && chouaib.team_id !== final.away_team_id) {
      console.error('[final] Reffas Chouaib did not play the final; Man of the Match not changed');
      return;
    }
    db.prepare(`UPDATE matches SET mvp_player_id = ?, mvp_mode = 'manual', mvp_score = NULL WHERE id = ?`).run(
      chouaib.id,
      final.id
    );
    db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)').run(MARKER, 'done');
    logActivity('UPDATE_MATCH_RESULT', 'Grand Final Man of the Match set to Reffas Chouaib', 'system');
  } catch (err) {
    console.error('[final] could not set the Man of the Match:', err);
  }
}

/**
 * Organiser decisions after the final:
 * - new award "Most Goal Contributions" (G/A) for Bouguedah Amine, revealed;
 * - Team of the Tournament: Oussama Meraihai takes MAHDI DAHMANI's place (team stays hidden).
 * Each runs once (marker in the settings).
 */
export function applyPostFinalAwardDecisionsOnce() {
  const isDone = (m: string) => Boolean(db.prepare('SELECT 1 FROM tournament_settings WHERE key = ?').get(m));
  const markDone = (m: string) =>
    db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)').run(m, 'done');
  const playerId = (name: string) =>
    (db.prepare('SELECT id FROM players WHERE name = ?').get(name) as { id: number } | undefined)?.id;

  const GA = 'datafix_award_most_ga_bouguedah_v1';
  try {
    if (!isDone(GA)) {
      const bouguedah = playerId('Bouguedah Amine');
      if (bouguedah) {
        db.prepare(
          `INSERT OR IGNORE INTO tournament_awards (award_key, title, subtitle) VALUES ('most_ga', 'Most Goal Contributions', 'Most Goals + Assists (G/A)')`
        ).run();
        db.prepare(
          `UPDATE tournament_awards SET selection_mode = 'manual', winner_player_id = ?, is_revealed = 1,
             revealed_at = COALESCE(revealed_at, ?), updated_at = CURRENT_TIMESTAMP
           WHERE award_key = 'most_ga'`
        ).run(bouguedah, new Date().toISOString());
        markDone(GA);
        logActivity('UPDATE_AWARDS', 'Most Goal Contributions (G/A) awarded to Bouguedah Amine and revealed', 'system');
      }
    }
  } catch (err) {
    console.error('[awards] could not set the G/A award:', err);
  }

  const TOTT = 'datafix_tott_oussama_for_mahdi_v1';
  try {
    if (!isDone(TOTT)) {
      const mahdi = playerId('MAHDI DAHMANI');
      const oussama = playerId('Oussama Meraihai');
      if (mahdi && oussama) {
        const data = getFullTournamentData({ isAdmin: true });
        const team = data.awards?.tott_data;
        const slots = team ? [...(team.starters || []), ...(team.substitutes || [])] : [];
        const mahdiSlot = slots.find((s) => s.player_id === mahdi);
        const p = data.players.find((x) => x.id === oussama);
        if (team && mahdiSlot && p && !slots.some((s) => s.player_id === oussama)) {
          Object.assign(mahdiSlot, {
            player_id: p.id,
            player_name: p.name,
            player_team_id: p.team_id,
            player_team_name: p.team_name || 'OSPF',
            goals: p.goals || 0,
            assists: p.assists || 0,
            mvps: p.mvps || 0,
            points: p.overall_points || 0,
          });
          db.prepare(
            `UPDATE tournament_awards SET data_json = ?, selection_mode = 'manual', updated_at = CURRENT_TIMESTAMP WHERE award_key = 'tott'`
          ).run(JSON.stringify(team));
          logActivity('UPDATE_AWARDS', 'Team of the Tournament: Oussama Meraihai replaces MAHDI DAHMANI', 'system');
        } else {
          console.warn('[awards] Team of the Tournament: MAHDI DAHMANI not in the team or Oussama already in it; unchanged');
        }
        markDone(TOTT);
      }
    }
  } catch (err) {
    console.error('[awards] could not update the Team of the Tournament:', err);
  }
}

/**
 * Creates the runner-up playoff by itself as soon as the group stage is complete
 * (runs at server start and after every saved result). Does nothing if the playoff
 * already has its teams, if the semi-finals are already drawn, or while group
 * matches remain.
 */
export function ensureRunnerUpPlayoff(adminUsername = 'system') {
  try {
    if (unfinishedGroupMatches() > 0) return;
    const playoff = db.prepare(`SELECT home_team_id, away_team_id FROM matches WHERE stage = 'playoff' LIMIT 1`).get() as
      | { home_team_id: number | null; away_team_id: number | null }
      | undefined;
    if (playoff && playoff.home_team_id && playoff.away_team_id) return;
    const semisDrawn = db
      .prepare(`SELECT 1 FROM matches WHERE stage = 'semi_final' AND (home_team_id IS NOT NULL OR away_team_id IS NOT NULL)`)
      .get();
    if (semisDrawn) return;
    autoPopulateKnockoutStage(adminUsername);
  } catch (err) {
    console.error('[knockout] could not create the runner-up playoff:', err);
  }
}

/**
 * Empties every knockout fixture that has not been played (teams, scores, votes) and puts the
 * tournament back in the group stage. Played knockout matches are never touched.
 */
export function resetKnockoutStage(adminUsername: string) {
  const open = db
    .prepare(
      `SELECT m.id FROM matches m
       WHERE m.stage != 'group' AND m.status != 'finished'
         AND NOT EXISTS (SELECT 1 FROM match_events e WHERE e.match_id = m.id)`
    )
    .all() as { id: number }[];
  const played = (
    db.prepare(`SELECT count(*) AS c FROM matches WHERE stage != 'group' AND status = 'finished'`).get() as { c: number }
  ).c;

  db.transaction(() => {
    for (const { id } of open) {
      db.prepare(
        `UPDATE matches SET home_team_id = NULL, away_team_id = NULL, home_score = NULL, away_score = NULL,
           home_penalties = NULL, away_penalties = NULL, status = 'upcoming', winner_team_id = NULL,
           mvp_player_id = NULL, mvp_score = NULL, home_gk_id = NULL, away_gk_id = NULL, guests_json = NULL,
           shootout_json = NULL, forfeit_team_id = NULL, clock_running = 0, clock_started_at = NULL,
           clock_accumulated_ms = 0, clock_period = NULL
         WHERE id = ?`
      ).run(id);
      // Votes were cast for teams that are no longer in this fixture.
      db.prepare('DELETE FROM fan_votes WHERE match_id = ?').run(id);
    }
    if (played === 0 && unfinishedGroupMatches() > 0) {
      db.prepare(`UPDATE tournament_settings SET value = 'Group Stage' WHERE key = 'current_stage'`).run();
    }
  })();

  logActivity('RESET_KNOCKOUT', `Knockout fixtures cleared (${open.length} unplayed match(es))`, adminUsername);
  return { success: true, cleared: open.length, message: `Knockout stage reset: ${open.length} fixture(s) cleared.` };
}

export function getActivityLogs(limit: number = 50): ActivityLog[] {
  return db.prepare('SELECT * FROM activity_logs ORDER BY created_at DESC LIMIT ?').all(limit) as ActivityLog[];
}

export function designateTeamGoalkeeper(
  teamId: number,
  playerId: number | null,
  adminUsername: string = 'MAHDIDHMN'
) {
  if (playerId) {
    const player = db.prepare('SELECT id, name, team_id FROM players WHERE id = ?').get(playerId) as any;
    if (!player || player.team_id !== teamId) {
      throw new Error('Selected player does not belong to this team.');
    }
  }

  const tx = db.transaction(() => {
    // 1. Reset current GK on this team
    db.prepare(`UPDATE players SET is_goalkeeper = 0 WHERE team_id = ?`).run(teamId);

    // 2. Assign team goalkeeper_id
    db.prepare(`UPDATE teams SET goalkeeper_id = ? WHERE id = ?`).run(playerId, teamId);

    // 3. Mark the new GK
    if (playerId) {
      db.prepare(`UPDATE players SET is_goalkeeper = 1, position = 'Goalkeeper' WHERE id = ?`).run(playerId);
    }
  });

  tx();
  logActivity('DESIGNATE_GOALKEEPER', `Designated player #${playerId || 'None'} as goalkeeper for team #${teamId}`, adminUsername);
  return { success: true };
}

export function updatePlayerPositions(
  updates: { id: number; position: string; is_goalkeeper?: boolean }[],
  adminUsername: string = 'MAHDIDHMN'
) {
  const updateStmt = db.prepare(`
    UPDATE players
    SET position = ?,
        is_goalkeeper = CASE WHEN ? = 'Goalkeeper' OR ? = 1 THEN 1 ELSE 0 END
    WHERE id = ?
  `);

  const tx = db.transaction(() => {
    for (const u of updates) {
      updateStmt.run(u.position, u.position, u.is_goalkeeper ? 1 : 0, u.id);
    }
  });

  tx();
  logActivity('UPDATE_POSITIONS', `Updated positions for ${updates.length} players`, adminUsername);
  return { success: true };
}

export function updateAward(
  awardKey: AwardKey,
  params: {
    winner_player_id?: number | null;
    selection_mode?: 'auto' | 'manual';
    is_locked?: boolean;
    is_revealed?: boolean;
    data_json?: any;
  },
  adminUsername: string = 'MAHDIDHMN'
) {
  const existing = db.prepare('SELECT * FROM tournament_awards WHERE award_key = ?').get(awardKey) as any;

  const winner_player_id = params.winner_player_id !== undefined ? params.winner_player_id : existing?.winner_player_id;
  const selection_mode = params.selection_mode !== undefined ? params.selection_mode : (existing?.selection_mode || 'auto');
  const is_locked = params.is_locked !== undefined ? (params.is_locked ? 1 : 0) : (existing?.is_locked || 0);
  const is_revealed = params.is_revealed !== undefined ? (params.is_revealed ? 1 : 0) : (existing?.is_revealed || 0);
  const data_json = params.data_json !== undefined ? (params.data_json ? JSON.stringify(params.data_json) : null) : existing?.data_json;
  const revealed_at = is_revealed ? (existing?.revealed_at || new Date().toISOString()) : null;

  db.prepare(`
    INSERT INTO tournament_awards (award_key, title, subtitle, winner_player_id, selection_mode, is_locked, is_revealed, revealed_at, data_json, updated_at)
    VALUES (?, COALESCE(?, ?), ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)
    ON CONFLICT(award_key) DO UPDATE SET
      winner_player_id = excluded.winner_player_id,
      selection_mode = excluded.selection_mode,
      is_locked = excluded.is_locked,
      is_revealed = excluded.is_revealed,
      revealed_at = excluded.revealed_at,
      data_json = excluded.data_json,
      updated_at = CURRENT_TIMESTAMP
  `).run(
    awardKey,
    existing?.title || awardKey,
    awardKey,
    existing?.subtitle || null,
    winner_player_id,
    selection_mode,
    is_locked,
    is_revealed,
    revealed_at,
    data_json
  );

  // Sync with legacy settings keys for compatibility
  const insertSetting = db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)');
  if (awardKey === 'pot') {
    insertSetting.run('awards_pot_mode', selection_mode);
    insertSetting.run('awards_pot_locked', is_locked ? 'true' : 'false');
    insertSetting.run('awards_pot_revealed', is_revealed ? 'true' : 'false');
    if (winner_player_id) insertSetting.run('awards_pot_player_id', String(winner_player_id));
    if (is_revealed && revealed_at) insertSetting.run('awards_pot_revealed_at', revealed_at);
  } else if (awardKey === 'tott') {
    insertSetting.run('awards_tott_revealed', is_revealed ? 'true' : 'false');
    if (data_json) insertSetting.run('awards_tott_data', data_json);
    if (is_revealed && revealed_at) insertSetting.run('awards_tott_revealed_at', revealed_at);
  }

  logActivity('UPDATE_AWARD', `Updated award ${awardKey} (revealed: ${Boolean(is_revealed)}, locked: ${Boolean(is_locked)})`, adminUsername);
  return { success: true };
}

export function revealAllAwards(isRevealed: boolean, adminUsername: string = 'MAHDIDHMN') {
  const revealedVal = isRevealed ? 1 : 0;
  const now = isRevealed ? new Date().toISOString() : null;

  db.prepare(`
    UPDATE tournament_awards
    SET is_revealed = ?,
        revealed_at = ?,
        updated_at = CURRENT_TIMESTAMP
  `).run(revealedVal, now);

  const insertSetting = db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)');
  insertSetting.run('awards_pot_revealed', isRevealed ? 'true' : 'false');
  insertSetting.run('awards_tott_revealed', isRevealed ? 'true' : 'false');
  if (isRevealed && now) {
    insertSetting.run('awards_pot_revealed_at', now);
    insertSetting.run('awards_tott_revealed_at', now);
  }

  logActivity('REVEAL_ALL_AWARDS', `${isRevealed ? 'Revealed all' : 'Hidden all'} tournament awards together`, adminUsername);
  return { success: true };
}

export function updateScoringWeights(
  weights: Record<string, number>,
  minAppearances: number = 1,
  adminUsername: string = 'MAHDIDHMN'
) {
  const insertSetting = db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)');
  if (weights.goal !== undefined) insertSetting.run('mvp_weight_goal', String(weights.goal));
  if (weights.assist !== undefined) insertSetting.run('mvp_weight_assist', String(weights.assist));
  if (weights.motm !== undefined) insertSetting.run('mvp_weight_motm', String(weights.motm));
  if (weights.gk_clean_sheet !== undefined) insertSetting.run('mvp_weight_gk_clean_sheet', String(weights.gk_clean_sheet));
  if (weights.def_clean_sheet !== undefined) insertSetting.run('mvp_weight_def_clean_sheet', String(weights.def_clean_sheet));
  if (weights.yellow_card !== undefined) insertSetting.run('mvp_weight_yellow_card', String(weights.yellow_card));
  if (weights.red_card !== undefined) insertSetting.run('mvp_weight_red_card', String(weights.red_card));
  if (weights.gk_goal !== undefined) insertSetting.run('mvp_weight_gk_goal', String(weights.gk_goal));
  if (weights.gk_assist !== undefined) insertSetting.run('mvp_weight_gk_assist', String(weights.gk_assist));
  if (weights.gk_save !== undefined) insertSetting.run('mvp_weight_gk_save', String(weights.gk_save));
  if (weights.gk_penalty_save !== undefined) insertSetting.run('mvp_weight_gk_penalty_save', String(weights.gk_penalty_save));
  insertSetting.run('pot_min_appearances', String(minAppearances));

  logActivity('UPDATE_WEIGHTS', `Updated tournament award scoring weights (min apps: ${minAppearances})`, adminUsername);
  return { success: true };
}

export function updateAwardsSettings(
  params: {
    pot_mode?: 'auto' | 'manual';
    pot_player_id?: number | null;
    pot_locked?: boolean;
    pot_revealed?: boolean;
    tott_revealed?: boolean;
    tott_data?: any;
  },
  adminUsername: string = 'MAHDIDHMN'
) {
  const insertSetting = db.prepare('INSERT OR REPLACE INTO tournament_settings (key, value) VALUES (?, ?)');

  if (params.pot_mode !== undefined) {
    insertSetting.run('awards_pot_mode', params.pot_mode);
  }
  if (params.pot_player_id !== undefined) {
    insertSetting.run('awards_pot_player_id', params.pot_player_id ? String(params.pot_player_id) : '');
  }
  if (params.pot_locked !== undefined) {
    insertSetting.run('awards_pot_locked', params.pot_locked ? 'true' : 'false');
  }
  if (params.pot_revealed !== undefined) {
    insertSetting.run('awards_pot_revealed', params.pot_revealed ? 'true' : 'false');
    if (params.pot_revealed) {
      insertSetting.run('awards_pot_revealed_at', new Date().toISOString());
    }
  }
  if (params.tott_revealed !== undefined) {
    insertSetting.run('awards_tott_revealed', params.tott_revealed ? 'true' : 'false');
    if (params.tott_revealed) {
      insertSetting.run('awards_tott_revealed_at', new Date().toISOString());
    }
  }
  if (params.tott_data !== undefined) {
    insertSetting.run('awards_tott_data', params.tott_data ? JSON.stringify(params.tott_data) : '');
  }

  logActivity('UPDATE_AWARDS', `Awards ceremony settings updated by ${adminUsername}`, adminUsername);
  return { success: true };
}

