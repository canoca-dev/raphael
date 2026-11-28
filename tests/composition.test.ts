import { describe, expect, it } from 'vitest';
import { loadChampionTable } from '../src/main/champdata';
import { analyzeComposition, assignRoles, isSummonersRift, likelyPositions, tablePrior, type SlotInput } from '../src/shared/composition';

const table = loadChampionTable().rows;
const ID = Object.fromEntries([...table.values()].map((r) => [r.key, r.id])) as Record<string, number>;

/** Takım kur: ['Garen', 'Vi'] ya da [['Nami', 'UTILITY']] gibi; boş yerler 0. */
function team(champs: (string | [string, string?, boolean?])[], size = 5): SlotInput[] {
  const slots: SlotInput[] = champs.map((c, i) => {
    const [key, position, locked] = Array.isArray(c) ? c : [c];
    if (!ID[key]) throw new Error(`tabloda yok: ${key}`);
    return { cellId: i, championId: ID[key], name: key, locked: locked ?? true, position };
  });
  while (slots.length < size) slots.push({ cellId: slots.length, championId: 0, locked: false });
  return slots;
}

const offset = (slots: SlotInput[]) => slots.map((s) => ({ ...s, cellId: s.cellId + 5 }));
const analyze = (us: SlotInput[], them: SlotInput[] = team([])) => analyzeComposition({ table, us, them: offset(them) });
const rules = (a: ReturnType<typeof analyze>) => a.notes.map((n) => n.rule);

describe('rol tahmini', () => {
  const prior = (id: number) => tablePrior(table.get(id));

  it('tek rollü şampiyonlar yerine oturur', () => {
    const ids = ['Garen', 'Vi', 'Zed', 'Caitlyn', 'Leona'].map((k) => ({ championId: ID[k] }));
    const shares = assignRoles(ids, prior);
    expect(shares.map((s) => likelyPositions(s))).toEqual([['TOP'], ['JUNGLE'], ['MIDDLE'], ['BOTTOM'], ['UTILITY']]);
  });

  it('esnek şampiyonda iki ihtimal yazılır, takım belli oldukça netleşir', () => {
    const alone = assignRoles([{ championId: ID.Sett }], prior);
    expect(likelyPositions(alone[0])).toEqual(['TOP', 'UTILITY']);
    const withGaren = assignRoles([{ championId: ID.Sett }, { championId: ID.Garen }], prior);
    expect(likelyPositions(withGaren[0])).toEqual(['UTILITY']);
    expect(likelyPositions(withGaren[1])).toEqual(['TOP']);
  });

  it('rolü bilinen şampiyon o rolü kapatır', () => {
    const shares = assignRoles([{ championId: ID.Sett, fixed: 'TOP' }, { championId: ID.Garen }], prior);
    expect(shares[0].TOP).toBe(1);
    expect(likelyPositions(shares[1])).not.toContain('TOP');
  });

  it('paylar her şampiyon için 1 eder', () => {
    const shares = assignRoles(['Pantheon', 'Poppy', 'Gragas', 'Sett'].map((k) => ({ championId: ID[k] })), prior);
    for (const s of shares) expect(Object.values(s).reduce((a, b) => a + b, 0)).toBeCloseTo(1, 6);
  });

  it('veriden gelen rol dağılımı tablonun yerine geçer (3b için)', () => {
    const a = analyzeComposition({
      table,
      us: team([]),
      them: offset(team(['Sett'])),
      rolePrior: (id) => (id === ID.Sett ? { JUNGLE: 1 } : undefined),
    });
    expect(a.them.champions[0].positions).toEqual(['JUNGLE']);
  });
});

describe('kompozisyon kuralları', () => {
  it('ön saf yok: kalan seçim varsa nasıl kapanacağını söyler', () => {
    const a = analyze(team(['Fiora', 'Khazix', 'Syndra']));
    const n = a.notes.find((x) => x.rule === 'no-frontline')!;
    expect(n.side).toBe('us');
    expect(n.text).toMatch(/Kalan seçimlerde/);
    expect(n.basis).toBe("Riot'un dayanıklılık puanı (1-3): 3 olan yok, 2 olan 1 (Fiora). Eşik: birinde 3 ya da en az 2 şampiyonda 2.");
    // İki şampiyonda 2 (Fiora, Darius) ön saf sayılır.
    expect(rules(analyze(team(['Fiora', 'Khazix', 'Darius'])))).not.toContain('no-frontline');
    expect(rules(analyze(team(['Fiora', 'Khazix', 'Syndra', 'Malphite'])))).not.toContain('no-frontline');
  });

  it('2 şampiyonla erken uyarı vermez', () => {
    expect(rules(analyze(team(['Fiora', 'Khazix'])))).toEqual([]);
  });

  it('tek tip hasar: tank ve güçlendiricilerin hasarı az sayılır', () => {
    const a = analyze(team(['Aatrox', 'LeeSin', 'Zed', 'Jinx', 'Thresh']));
    expect(a.us.damage!.physical).toBeGreaterThan(0.75);
    const n = a.notes.find((x) => x.rule === 'one-damage-type')!;
    expect(n.text).toMatch(/çoğu fiziksel/);
    expect(n.basis).toMatch(/Büyü: Thresh/);
    expect(rules(analyze(team(['Aatrox', 'LeeSin', 'Syndra', 'Jinx', 'Thresh'])))).not.toContain('one-damage-type');
  });

  it('rakipte güçlü başlatma, bizde ayırma ve koruma azsa', () => {
    const them = team(['Malphite', 'JarvanIV', 'Leona']);
    expect(rules(analyze(team(['Jinx', 'Zed', 'Aatrox']), them))).toContain('strong-engage');
    expect(rules(analyze(team(['Jinx', 'Zed', 'Janna']), them))).not.toContain('strong-engage');
  });

  it('rakipte birden çok suikastçı ya da dalıcı', () => {
    const n = analyze(team([]), team(['Zed', 'Vi'])).notes.find((x) => x.rule === 'divers')!;
    expect(n.text).toMatch(/2 suikastçı ya da dalıcı var \(Zed, Vi\)/);
    expect(rules(analyze(team([]), team(['Zed', 'Garen'])))).not.toContain('divers');
  });

  it('rakip uzaktan yıpratıyor, bizde başlatma düşük', () => {
    const them = team(['Xerath', 'Jayce', 'Ezreal']);
    expect(rules(analyze(team(['Jinx', 'Syndra']), them))).toContain('poke');
    expect(rules(analyze(team(['Malphite', 'Leona']), them))).not.toContain('poke');
  });

  it('bot: rakip destek öncü tank, bizimki güçlendirici', () => {
    const a = analyze(team([['Nami', 'UTILITY'], ['Jinx', 'BOTTOM']]), team(['Leona', 'Caitlyn']));
    const n = a.notes.find((x) => x.rule === 'bot-engage-vs-enchanter')!;
    expect(n.text).toBe('Rakip destek Leona erken seviyelerde başlatabilir.');
    // Rakibin desteği belli değilse (Pantheon: üst, destek ya da orta) uyarı yok.
    expect(rules(analyze(team([['Nami', 'UTILITY']]), team(['Pantheon'])))).not.toContain('bot-engage-vs-enchanter');
  });

  it('kitle kontrolü ve başlatma az', () => {
    const r = rules(analyze(team(['Fiora', 'MasterYi', 'Katarina', 'Draven'])));
    expect(r).toContain('low-cc');
    expect(r).toContain('low-engage');
  });

  it('kilitlenmemiş seçime dayanan uyarı "muhtemel" işaretlenir', () => {
    const a = analyze(team(['Fiora', 'Khazix', ['Syndra', undefined, false]]));
    expect(a.notes.find((x) => x.rule === 'no-frontline')!.tentative).toBe(true);
    expect(a.us.champions.find((c) => c.name === 'Syndra')!.locked).toBe(false);
  });

  it('tabloda olmayan şampiyon analize katılmaz ve listelenir', () => {
    const us = team(['Fiora', 'Khazix']);
    us[2] = { cellId: 2, championId: 9999, name: 'Yeni Şampiyon', locked: true };
    const a = analyze(us);
    expect(a.missing).toEqual(['Yeni Şampiyon']);
    expect(a.us.counted).toBe(2);
    expect(rules(a)).not.toContain('no-frontline');
  });

  it('profil toplamları tablodaki puanların toplamı', () => {
    const a = analyze(team(['Malphite', 'Leona']));
    expect(a.us.traits.engage).toBe(table.get(ID.Malphite)!.traits.engage + table.get(ID.Leona)!.traits.engage);
    expect(a.us.remaining).toBe(3);
  });

  it('yalnız Sihirdar Vadisi', () => {
    expect(isSummonersRift(420, undefined)).toBe(true);
    expect(isSummonersRift(440, 11)).toBe(true);
    expect(isSummonersRift(450, undefined)).toBe(false); // ARAM
    expect(isSummonersRift(1700, undefined)).toBe(false); // Arena
    expect(isSummonersRift(undefined, 11)).toBe(true);
    expect(isSummonersRift(0, 12)).toBe(false);
    expect(isSummonersRift(undefined, undefined)).toBe(true);
  });

  it('her uyarının dayanağı yazılı ve dil dikte etmiyor', () => {
    const a = analyze(team(['Fiora', 'Khazix', 'Syndra', 'Draven']), team(['Malphite', 'JarvanIV', 'Leona', 'Xerath', 'Jayce']));
    expect(a.notes.map((n) => n.rule).sort()).toEqual(['low-engage', 'no-frontline', 'poke']);
    for (const n of a.notes) {
      expect(n.basis.length).toBeGreaterThan(10);
      expect(n.text).not.toMatch(/(^|\s)(seç|seçin|seçmelisin|almalısın)([\s.,;]|$)/iu);
    }
  });
});
