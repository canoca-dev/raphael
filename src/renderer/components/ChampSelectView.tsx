import { CLASS_NAMES } from '../../shared/champtable';
import { POSITION_NAMES, type AnalyzedChampion } from '../../shared/composition';
import type { AppState, ChampSelectState } from '../../shared/types';
import { championIcon, queueName } from '../format';
import { CompositionPanel } from './CompositionPanel';
import { PlayerCard } from './PlayerCard';

export function ChampSelectView({ state, cs }: { state: AppState; cs: ChampSelectState }) {
  const analyzed = new Map<number, AnalyzedChampion>();
  for (const c of [...(cs.analysis?.us.champions ?? []), ...(cs.analysis?.them.champions ?? [])]) analyzed.set(c.cellId, c);
  const classOf = (cellId: number) => {
    const c = analyzed.get(cellId)?.class;
    return c ? CLASS_NAMES[c] : undefined;
  };
  return (
    <div className="champselect">
      {cs.anonymous && (
        <div className="notice">
          {queueName(cs.queueId) || 'Dereceli'} seçim ekranında Riot oyuncuları gizliyor. Kurallar gereği burada yalnızca sen ve
          grubundaki arkadaşların görünür. Herkesin bilgisi yükleme ekranı başlayınca gelecek.
        </div>
      )}
      {cs.analysis ? <CompositionPanel analysis={cs.analysis} /> : cs.analysisOff && <div className="muted small">{cs.analysisOff}</div>}
      <section>
        <h2>Takımın {cs.queueId && !cs.anonymous ? <span className="muted">· {queueName(cs.queueId)}</span> : null}</h2>
        <div className="cards">
          {cs.myTeam.map((p) => (
            <PlayerCard
              key={p.cellId}
              version={state.ddragonVersion}
              label={p.label}
              championKey={p.championKey}
              championName={p.championName}
              position={p.position}
              isMe={p.isMe}
              hidden={!p.revealed}
              tentative={p.championId > 0 && p.locked === false}
              champClass={classOf(p.cellId)}
              stats={p.stats}
              hasApiKey={state.hasApiKey}
              queueId={cs.queueId}
            />
          ))}
        </div>
      </section>
      <section>
        <h2>Rakip seçimleri</h2>
        <div className="picks">
          {cs.theirPicks.map((p) => {
            const a = analyzed.get(p.cellId);
            const role = a?.positions.length ? a.positions.map((x) => POSITION_NAMES[x]).join(' ya da ') : undefined;
            return (
              <Pick
                key={p.cellId}
                version={state.ddragonVersion}
                championKey={p.championKey}
                name={p.championId ? p.championName ?? '?' : 'Seçiyor...'}
                detail={[classOf(p.cellId), role && `muhtemelen ${role}`].filter(Boolean).join(' · ')}
              />
            );
          })}
        </div>
      </section>
      {cs.bans.length > 0 && (
        <section>
          <h2>Yasaklar</h2>
          <div className="picks small-picks">
            {cs.bans.map((b) => (
              <Pick key={b.championId} version={state.ddragonVersion} championKey={b.championKey} name={b.championName ?? '?'} />
            ))}
          </div>
        </section>
      )}
    </div>
  );
}

function Pick({ version, championKey, name, detail }: { version?: string; championKey?: string; name: string; detail?: string }) {
  const icon = championIcon(version, championKey);
  return (
    <div className="pick">
      {icon ? <img src={icon} alt="" /> : <div className="champ empty" />}
      <span>{name}</span>
      {detail && <span className="detail">{detail}</span>}
    </div>
  );
}
