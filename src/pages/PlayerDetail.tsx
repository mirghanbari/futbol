import { Link, useParams } from "react-router-dom";
import { ageFrom, playerById, statsForPlayer, teamById } from "../data";
import { useCompetitionPage } from "../data/useCompetitionPage";
import { LeagueStatus } from "../components/LeagueStatus";
import { useSeo } from "../data/seo";
import { basicStatsSource, fotmobCutoff } from "../data/fotmob";
import type { PlayerSeasonStats } from "../data/types";

type StatKey = Exclude<keyof PlayerSeasonStats, "playerId" | "season" | "ratedMatches">;

interface StatRow {
  key: StatKey;
  label: string;
}

const STATS: StatRow[] = [
  { key: "matchesPlayed", label: "Appearances" },
  { key: "minutes", label: "Minutes" },
  { key: "goals", label: "Goals" },
  { key: "assists", label: "Assists" },
  { key: "shots", label: "Shots" },
  { key: "shotsOnTarget", label: "Shots on target" },
  { key: "saves", label: "Saves" },
  { key: "yellowCards", label: "Yellow cards" },
  { key: "redCards", label: "Red cards" },
];

const FOTMOB_STATS: StatRow[] = [
  { key: "avgRating", label: "Avg. rating" },
  { key: "xg", label: "xG" },
  { key: "xa", label: "xA" },
  { key: "tackles", label: "Tackles" },
  { key: "interceptions", label: "Interceptions" },
  { key: "clearances", label: "Clearances" },
  { key: "duelsWon", label: "Duels won" },
];

function StatsCard({ title, badge, rows, stats }: { title: string; badge: string; rows: StatRow[]; stats: PlayerSeasonStats }) {
  const present = rows.filter(({ key }) => stats[key] != null);
  if (present.length === 0) return null;
  return (
    <section>
      <h2>{title}</h2>
      <span className="source-badge">{badge}</span>
      <div className="card" style={{ marginTop: "0.75rem" }}>
        <table>
          <tbody>
            {present.map(({ key, label }) => (
              <tr key={key}>
                <td style={{ color: "var(--muted)" }}>{label}</td>
                <td className="num" style={{ textAlign: "right", fontWeight: 700 }}>
                  {stats[key]}
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

export default function PlayerDetail() {
  const { competitionId, playerId } = useParams();
  const { competition, data, error, loading } = useCompetitionPage(competitionId);
  const player = data && playerId ? playerById(data, playerId) : undefined;
  const team = data && player ? teamById(data, player.teamId) : undefined;

  useSeo({
    title: player ? player.name : "Player",
    description:
      player && team
        ? `${player.name} (${player.position ?? "player"}) — ${player.former ? "formerly " : ""}${team.name} profile and stats.`
        : undefined,
    jsonLd: player
      ? {
          "@context": "https://schema.org",
          "@type": "Person",
          name: player.name,
          nationality: player.nationality,
          ...(team && !player.former ? { memberOf: { "@type": "SportsTeam", name: team.name } } : {}),
        }
      : undefined,
  });

  if (error || loading) return <LeagueStatus error={error} loading={loading} />;
  if (!data) return null;
  if (!player) return <p>Player not found.</p>;

  const age = ageFrom(player.dateOfBirth);
  const stats = statsForPlayer(data, player.id);

  return (
    <div>
      <p>
        <Link to={`/players/${competitionId}`}>← Back to {competition?.name ?? "players"}</Link>
      </p>
      <h1 style={{ display: "flex", alignItems: "center", gap: "0.7rem" }}>
        {team?.crest && <img className="crest" src={team.crest} alt="" style={{ width: 32, height: 32 }} />}
        {player.name}
      </h1>
      <p>
        {player.position ?? "Position unknown"} ·{" "}
        {team ? <Link to={`/teams/${competitionId}/${team.id}`}>{team.name}</Link> : player.teamId}
        {player.former && " (left)"}
      </p>
      <p style={{ color: "var(--muted)" }}>
        {player.nationality}
        {age !== null && ` · Age ${age}`}
        {player.dateOfBirth && ` · Born ${new Date(player.dateOfBirth).toLocaleDateString()}`}
      </p>

      {data.isFallbackStats && (
        <p className="season-banner">Showing {data.statsSeason ?? "last"} season stats.</p>
      )}

      {stats ? (
        <>
          <StatsCard
            title={`${data.statsSeason ?? "Season"} stats`}
            badge={basicStatsSource(data.statsSeason)}
            rows={player.position === "Goalkeeper" ? STATS : STATS.filter(({ key }) => key !== "saves")}
            stats={stats}
          />
          <StatsCard
            title="Detailed stats"
            badge={["FotMob", fotmobCutoff(data.statsSeason)].filter(Boolean).join(" · ")}
            rows={FOTMOB_STATS}
            stats={stats}
          />
        </>
      ) : (
        <p>No stats recorded yet this season.</p>
      )}
    </div>
  );
}
