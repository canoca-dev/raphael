import { TRAIT_NAMES, TRAITS, type Trait } from '../../shared/champtable';
import type { CompositionAnalysis, CompositionNote, TeamProfile } from '../../shared/composition';
import './composition.css';

const MAX_PER_TEAM = 15; // 5 şampiyon × en yüksek puan 3

export function CompositionPanel({ analysis }: { analysis: CompositionAnalysis }) {
  const { us, them, notes } = analysis;
  const ours = notes.filter((n) => n.side === 'us');
  const theirs = notes.filter((n) => n.side === 'them');
  return (
    <section className="comp">
      <h2>Kompozisyon</h2>
      <div className="comp-grid">
        <div className="comp-notes">
          <NoteList
            title="Takımının eksikleri"
            notes={ours}
            empty={us.counted < 3 ? 'Değerlendirmek için takımında en az 3 şampiyon olmalı.' : 'Kurallara göre belirgin bir eksik yok.'}
          />
          <NoteList
            title="Rakibin tehditleri"
            notes={theirs}
            empty={them.counted === 0 ? 'Rakip henüz şampiyon kilitlemedi.' : 'Kurallara göre belirgin bir tehdit yok.'}
          />
          {analysis.missing.length > 0 && (
            <div className="warn">
              Tabloda yok, analize katılmadı: {analysis.missing.join(', ')}. Şampiyon tablosu güncellenince eklenecek.
            </div>
          )}
        </div>
        <Profile us={us} them={them} />
      </div>
      <p className="muted small comp-foot">
        Uyarılar elle yazılmış kurallardan ve şampiyon tablosundan geliyor (sınıf, kitle kontrolü ve ön saf Riot'un puanları);
        henüz maç verisiyle sınanmadı ve kazanma oranı göstermez. Soluk yazılanlar kilitlenmemiş seçime göre.
      </p>
    </section>
  );
}

function NoteList({ title, notes, empty }: { title: string; notes: CompositionNote[]; empty: string }) {
  return (
    <div className="comp-list">
      <h3>{title}</h3>
      {notes.length === 0 ? (
        <div className="muted small">{empty}</div>
      ) : (
        notes.map((n) => (
          <div key={n.rule} className={`comp-note ${n.level === 'warn' ? 'is-warn' : 'is-info'} ${n.tentative ? 'tentative' : ''}`} data-rule={n.rule}>
            <div>{n.text}</div>
            <div className="basis">{n.basis}</div>
          </div>
        ))
      )}
    </div>
  );
}

function Profile({ us, them }: { us: TeamProfile; them: TeamProfile }) {
  return (
    <div className="comp-profile">
      <div className="comp-row head">
        <span>Takımın ({us.counted}/5)</span>
        <span />
        <span>Rakip ({them.counted}/5)</span>
      </div>
      {TRAITS.map((t: Trait) => (
        <div className="comp-row" key={t}>
          <Bar value={us.traits[t]} side="us" />
          <span className="comp-label">{TRAIT_NAMES[t]}</span>
          <Bar value={them.traits[t]} side="them" />
        </div>
      ))}
      <div className="comp-row">
        <Damage team={us} />
        <span className="comp-label" title="Tablodaki hasar türlerinden kaba tahmin; gerçek oranlar maç verisinden gelecek">
          <span className="phys-text">Fiziksel</span> / <span className="magic-text">büyü</span>
        </span>
        <Damage team={them} />
      </div>
    </div>
  );
}

function Bar({ value, side }: { value: number; side: 'us' | 'them' }) {
  return (
    <span className={`comp-bar ${side}`}>
      <span className="fill" style={{ width: `${Math.min(100, (value / MAX_PER_TEAM) * 100)}%` }} />
      <span className="num">{value}</span>
    </span>
  );
}

function Damage({ team }: { team: TeamProfile }) {
  if (!team.damage) return <span className="comp-dmg empty" />;
  const p = Math.round(team.damage.physical * 100);
  return (
    <span className="comp-dmg" title={`Kaba tahmin: fiziksel ağırlıklı ${p}, büyü ağırlıklı ${100 - p}`}>
      <span className="phys" style={{ width: `${p}%` }} />
      <span className="magic" style={{ width: `${100 - p}%` }} />
    </span>
  );
}
