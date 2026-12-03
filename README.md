# Raphael

Kişisel League of Legends yardımcısı (Windows). Porofessor benzeri:

- **Şampiyon seçimi:** Kendi rankın, seçtiğin şampiyondaki ustalığın, son maçların; grubundaki arkadaşların bilgisi; iki takımın seçimleri ve yasaklar.
- **Kompozisyon analizi (seçim ekranı):** Her seçim ve yasaklamadan sonra 1 saniye içinde iki takımın profilini (başlatma, ayırma, koruma, yıpratma, kitle kontrolü, alan etkisi, ön saf, menzil, hasar türü), takımının eksiklerini ve rakibin tehditlerini yazar; rakiplerin rolünü tahmin eder. Yalnız şampiyonlara bakar, oyuncu verisi kullanmaz; yalnız Sihirdar Vadisi'nde çalışır. Uyarılar [şampiyon tablosundan](data/README.md) ve elle yazılmış kurallardan gelir, her birinin yanında neye dayandığı yazar.
- **Yükleme ekranı:** 10 oyuncunun hepsi için rank, sezon kazanma oranı, son maçlar, o şampiyondaki ustalık ve kısa etiketler ("Main", "Son 3 maçını kaybetti", "Bu şampiyonu hiç oynamamış" gibi).
- **Oyun içi:** Ana pencerede iki takımın tablosu; oyunun üstünde duran küçük pencerede süre, skor, eşya altını farkı, ejderha/baron sayacı, rakiplerin rankı ve ölüm sayaçları.

Yalnızca Riot'un açtığı API'leri **okur**: LoL client'ının yerel API'si (LCU), oyunun Live Client Data API'si (127.0.0.1:2999) ve Riot Games API. Oyuna müdahale etmez, bellek okumaz.

## Kurulum

1. [Releases](https://github.com/canoca-dev/raphael/releases/latest) sayfasından **Raphael-Kurulum-x.y.z.exe** dosyasını indir ve çalıştır. Yönetici izni istemez, birkaç saniyede kurulur ve Raphael açılır.
   - Windows "Bilgisayarınız korundu" derse **Ek bilgi** > **Yine de çalıştır**'a bas. Uygulama imzalı olmadığı için bu uyarı ilk kurulumda bir kez çıkar.
2. Raphael ilk açılışta **Ayarlar**'ı açar. Riot API anahtarını buraya yapıştırıp **Kaydet**'e bas (ya da anahtarı kopyalayıp **Panodan yapıştır**). Raphael anahtarı Riot'a sorarak dener; çalışıyorsa yeşil **Çalışıyor** yazar.
3. Bitti. Bundan sonra:
   - Windows açılınca Raphael arka planda başlar (saatin yanındaki simge). Şampiyon seçimi başlayınca pencere kendiliğinden öne gelir.
   - Pencereyi kapatınca arka planda çalışmaya devam eder. Tamamen kapatmak için simgeye sağ tıklayıp **Çıkış**.
   - Yeni sürümler kendiliğinden gelir: Raphael saatte bir GitHub'a bakar, yenisini arka planda indirir ve oyunda, sırada ya da şampiyon seçiminde değilken birkaç saniyeliğine kapanıp yeni sürümle açılır. Hemen bakmak için **Ayarlar** > **Güncelleme** > **Güncellemeleri denetle** (ya da saatin yanındaki simgeye sağ tıkla). Kendiliğinden kurmayı aynı yerden kapatabilirsin; o zaman üstte çıkan **Yeniden başlat ve kur**'a basman yeter.

Anahtar olmadan da açılır, ama yalnızca şampiyonlar ve isimler görünür.

## Riot API anahtarı

- **Günlük anahtar (Development):** developer.riotgames.com'a girince verilir, 24 saatte bir geçersiz olur ve yalnızca Riot sitesinde yenilenir (Raphael bunu senin yerine yapamaz). Süresi dolunca Raphael bildirim gösterir. Yenilemek için uygulamadaki **Riot sitesini aç**'a bas, **Regenerate API Key**'e bas, anahtarın yanındaki kopyala düğmesine tıkla ve Raphael'e dön: panodaki yeni anahtarı kendisi alır.
- **Kalıcı anahtar (Personal API Key):** Süresi dolmaz, her gün yenileme derdini bitirir. Başvuru:
  1. developer.riotgames.com'a Riot hesabınla giriş yap.
  2. Ana sayfadaki **Register Product** düğmesine bas, **Personal API Key**'i seç.
  3. Ürün adına `Raphael` yaz. Riot ayrıntılı açıklama istiyor; aşağıdaki metni açıklama alanına yapıştır (aynı metin uygulamada **Ayarlar** > **Kalıcı anahtar** altında **Metni kopyala** ile de alınabilir). Adres sorarsa: https://github.com/canoca-dev/raphael
  4. Kuralları kabul edip gönder. Riot inceler, sonuç sitedeki mesajlarına gelir (süre belirtilmiyor).
  5. Onaylanınca anahtar ürününün sayfasında görünür. Kopyala; Raphael panodan alır ya da **Ayarlar**'a yapıştırırsın.

Sınırlar (iki anahtar için de): saniyede 20, iki dakikada 100 istek. Uygulama bu sınırın altında kalır; bitmiş maçları `%APPDATA%\raphael\match-cache.json` içinde saklayarak istekleri azaltır.

Anahtar yalnızca bu bilgisayarda, `%APPDATA%\raphael\settings.json` içinde Windows'un kullanıcıya özel şifrelemesiyle (DPAPI) saklanır. Kurulum dosyasında ya da kodda anahtar yoktur (Riot kuralı: "Do not include your API key in your code, especially if you plan on distributing a binary").

<details>
<summary>Personal API Key başvuru metni</summary>

```
Raphael is a personal, non-commercial desktop helper for League of Legends, used only by me. It runs locally on my Windows PC. The source code is public on GitHub and my PC installs updates from there, but the app is not promoted and has no other users. The API key is stored only on my computer, never in the source code or the installer.
During champion select it shows my own stats (and my premade's), and from the loading screen on it shows the rank, recent matches and champion mastery of the players in my game.
Raphael also runs a rate-limited background job that collects public ranked match data (match-v5) from all regions and computes aggregate champion statistics locally, for my own personal research only. Results are never published or shared.
League Client (LCU) endpoints read: /lol-gameflow/v1/gameflow-phase, /lol-gameflow/v1/session, /lol-champ-select/v1/session, /lol-lobby/v2/lobby, /lol-summoner/v1/current-summoner, /lol-summoner/v2/summoners/puuid/{puuid}. Live Client Data API: /liveclientdata/allgamedata.
Riot API endpoints: account-v1 (by-riot-id), league-v4 (entries by-puuid; challenger, grandmaster and master leagues and entries by tier for the research job), champion-mastery-v4 (by-puuid, by-champion), match-v5 (match ids by-puuid, match details, match timelines), spectator-v5 (active game by puuid), lol-status-v4 (platform data, to check that the key works).
It respects champion select anonymity (no names or stats of anonymized players), shows no cooldown timers and does not dictate player decisions.
Source code: https://github.com/canoca-dev/raphael
```
</details>

## Kullanım

- LoL client'ı açıkken uygulama kendiliğinden bağlanır (sol üstte yeşil nokta).
- **Ctrl + Z:** oyun içi pencereyi aç/kapat. Kısayol yalnızca oyun sırasında etkindir; oyun dışında Ctrl + Z diğer programlarda geri alma olarak çalışmaya devam eder. **Ayarlar**'dan değiştirilebilir.
- **Ctrl + Shift + F11:** oyun içi pencereyi taşıma modu (ya da **Ayarlar** > **Pencerenin yerini değiştir**). Sürükle, bitince tekrar bas; konum saklanır.
- Oyun içi pencerenin oyunun üstünde görünmesi için oyun ayarlarında Görüntü > Pencere modu = **Kenarlıksız** seçilmeli. Tam ekranda görünmez.

## Dünya maçları

Raphael arka planda, arayüzden ayrı bir işlemde, dört bölgedeki (Avrupa, Kore ve Japonya, Amerika, Güneydoğu Asya ve Okyanusya) Zümrüt ve üstü oyuncuların **güncel yamada** oynadığı Tek/Çift dereceli maçları toplar, analize girenlerin üçte birinde dakika dakika zaman çizelgesini (timeline) de indirir ve `%APPDATA%\raphael\world\matches.db` dosyasında saklar. Seçim önerileri ve build analizi (sonraki aşamalar) bu veriyle çalışacak. Durumu, bölge seçimi, disk sınırı ve ölçümler **Ayarlar** > **Dünya maçları** bölümünde.

- **Nasıl:** her sunucunun Zümrüt+ oyuncu listesi (league-v4) iki günde bir çekilir. Oyunculara rastgele bir sırayla bakılır (liste yüksek kademeden başlayarak çekilse de bakılanlar kademelere listedeki oranlarıyla dağılır) ve güncel yamadaki maç kimlikleri alınır (sayfa sayfa, en fazla 500). Bakılan oyunculara yama boyunca oyun hızlarına göre yeniden bakılır: ~3 yeni maç birikince, çok oynayana en sık 12 saatte bir, az oynayana en geç 5 günde bir; yalnız son bakıştan sonraki maçları alınır. Zamanı gelen yeniden bakışlar yeni oyunculardan önce gelir. Daha önce görülmemiş her maç bir kez indirilir ve yalnız gereken alanlar yazılır (şampiyon, rol, sonuç, eşyalar, rünler, büyüler, hasar türleri, birkaç `challenges` alanı, yasaklar). Oyuncu adları ve puuid'ler maçlarda saklanmaz; yalnız 48 bitlik bir özet tutulur. Maçın kademesi ek istek atmadan bulunur: 10 oyuncudan kaçının Zümrüt+ listesinde olduğu ve ortalama kademeleri yazılır.
- **Güncel yama:** yamanın başladığı an sunucu başına veriden bulunur. Riot'un maç numaraları sunucuda zamanla arttığı için bir oyuncunun maç listesinde yama sınırı birkaç maç indirilerek ikili aramayla bulunur; sonra sınırın altındaki numaralar hiç indirilmez. Yeni yama gelince tarayıcı kendiliğinden ona geçer, kuyruktaki eski yama maçlarını atlar ve oyunculara yeni bir rastgele sırayla baştan bakar.
- **Timeline:** analize giren (10 oyuncudan en az 4'ü Zümrüt+) maçların üçte birinin zaman çizelgesi de indirilir. Hangi maçların seçileceği maç kimliğinden belirlenir: rastgele ama her seferinde aynı, maçın içeriğiyle ilgisiz. Timeline'sız maç 1 istek, timeline'lı 2 olduğu için kotanın aynı kısmıyla saatte ~%65 daha çok maç iner (sahte Riot sunucusuyla ölçüm: bölge başına saatte ~1200 yerine ~2000). Timeline'lar sıkıştırılarak saklanır (`timeline.ts`): dakikalık karelerde her oyuncunun altını, XP'si, seviyesi, CS'si, orman CS'si, konumu, kontrol süresi ve şampiyonlara verilen/alınan hasarı; olayların hepsi (eşya alma, satma, geri alma, yetenek sırası, seviye, totem, öldürme ve asistler, kule, plaka, canavar, ejderha ruhu, başarımlar) bütün alanlarıyla. Riot yeni bir olay ya da alan eklerse o da saklanır. Saklanmayanlar: karelerdeki şampiyon istatistikleri (eşya ve seviyeden hesaplanabilir) ve öldürmelerdeki hasar dökümleri. Riot'un ~600 KB'lık yanıtı maç başına ~12 KB'a iner; herkese açık gerçek timeline örneklerinde kayıpsız geri açıldığı denendi.
- **Oynanan maç tahmini:** her bölge için "bu yamada oynanan" maç sayısı örneklemden ölçülür. Oyuncuya bu yamada ilk bakıldığında yama başından beri oynadığı maçlar eksiksiz sayılır (yeniden bakışlar örneğe girmez). Kademe başına oyun hızı (oyuncu başına günlük maç) listedeki o kademenin oyuncu sayısıyla çarpılıp toplanır; bu, oyuncuların oynadığı toplam maç (oyuncu x maç) eder. Bir maç içindeki her Zümrüt+ oyuncudan bulunabildiği için farklı maç sayısına, maçlardaki Zümrüt+ oyuncu sayısına (k) göre çevrilir: k Zümrüt+ oyunculu bir maçın bulunma olasılığı 1 - (1 - f)^k ile düzeltilir (f: bakılan oyuncu oranı; Horvitz-Thompson). **Oynandı** analiz tanımıyla en az 4 Zümrüt+ oyunculu maçları sayar; en az 1 Zümrüt+ oyunculu sayı ipucunda. Oyuncu listesi tamamlanıp yeterli örnek (sunucu başına 30 oyuncu, 50 maç) birikince görünür. Ayarlar ayrıca son bir saatin indirme hızını ve yetişiyorsa kalan süreyi gösterir.
- **Kota:** Riot kotayı bölge başına sayar (günlük ve kişisel anahtarda 1 sn'de 20, 2 dk'da 100). Tarayıcı her bölgede bunun en fazla %90'ını, istekleri eşit aralıklarla yayarak kullanır; Riot'un yanıt başlıklarındaki gerçek sınırı ve sayımı okur, 429 gelirse Retry-After kadar bekler. Bölgelerin gerçekten ayrı sayılıp sayılmadığını da başlıklardan ölçüp **Ölçümler**'de gösterir.
- **Senin isteklerin önce:** kendi bölgende (Avrupa ve TR) sıra, şampiyon seçimi ve maç sırasında hiç istek atmaz. Client açıkken ve sen bilgisayarın başındayken kotanın yarısını kullanır; başında değilken (10 dakikadır klavye ve fare kullanılmadıysa ya da ekran kilitliyse) ya da client kapalıyken tamamını. Başına döndüğünde ya da client açıldığında 2 dakika kendi bölgende hiç istek atmaz: kota penceresi boşalır, sıraya girip seçim ekranına geldiğinde kota senin isteklerine kalır. Diğer bölgelerin kotası seninkinden ayrı olduğu için onlar maç sırasında da sürer; **Maç sırasında bütün bölgelerde dur** açılırsa (varsayılan kapalı) maç boyunca tamamen durur. Tarama işlemi Windows'ta "normalin altında" öncelikle çalışır.
- **Uyku:** tarama sürerken Windows'un uykuya geçmesini engeller (varsayılan açık; ekran yine kapanır, dizüstünde kapağı kapatmak yine uyutur). Anahtar yokken, disk dolunca ya da tarama kapalıyken bilgisayar normal uyur. Ayarlar > Dünya maçları'ndan kapatılabilir.
- **Disk:** varsayılan sınır 40 GB (maç başına ortalama ~9 KB: timeline'sız ~5 KB, timeline'lı ~17 KB; tam hızla bir yama ~25 GB). Sınıra gelince ya da diskte 5 GB'tan az yer kalınca en eski yama şampiyon x rol ve koridor eşleşmesi düzeyinde özetlenip ham satırları ve timeline'ları silinir; güncel yama silinmez, yalnız o kalırsa tarama durur.
- **İnternet:** her maç bir istek (sıkıştırılmış ~11 KB); timeline'ı seçilen maçlarda bir istek daha (~66 KB). Tam hızda dört bölgede günde ~6 GB'a kadar indirme yapar; günlük miktar **Ölçümler**'de görünür.
- **Anahtar:** günlük anahtarla 24 saatte bir durur, yeni anahtar girilince kaldığı yerden devam eder; kalıcı (Personal) anahtarla kesintisiz çalışır. Riot oyuncu kimliklerini anahtarın projesine göre şifrelediği için kalıcı anahtara geçince oyuncu listesi bir kez kendiliğinden baştan çekilir; maçlar kalır. Ayarlar'a kaydedilmiş anahtar reddedilirse ve `.env`'de çalışan başka bir anahtar varsa ona geçilir; `.env`, Ayarlar'daki anahtar kaydedildikten sonra değiştiyse açılışta doğrudan `.env`'deki kullanılır.

## Riot kuralları (neden bazı şeyler görünmüyor?)

- **Dereceli seçim ekranında anonimlik:** Riot, Tek/Çift (ve güvenli tarafta kalmak için Esnek) seçim ekranında diğer oyuncuların ismini ve istatistiğini göstermeyi uygulamalara yasaklıyor. Burada yalnızca sen ve grubundaki arkadaşların görünür; diğerleri "Takım arkadaşı N" olur ve hiçbir verisi çekilmez. İsimler yükleme ekranında açılır, analiz orada yapılır. Normal oyunlarda client'ın gösterdiği takım arkadaşları seçim ekranında da görünür.
- **Oyun içinde yasak olanlar:** rakibin yetenek, büyü ya da ulti bekleme süresini takip etmek; "şimdi git gank at" gibi karar dikte eden bildirimler; güç sıçraması bildirimleri. Bu uygulama bunları yapmaz.

## Sorun giderme

- **Ayarlar** > **Günlüğü aç** `%APPDATA%\raphael\raphael.log` dosyasını açar. Bir şey çalışmazsa önce buna bak.
- Üstte "Riot API anahtarının süresi dolmuş" yazıyorsa: **Riot sitesini aç** > **Regenerate API Key** > kopyala, Raphael'e dön.
- Oyun içi pencere Ctrl + Z ile açılmıyorsa: oyun **Kenarlıksız** modda mı? Başka bir program aynı kısayolu kullanıyorsa Raphael üstte uyarır; **Ayarlar**'dan başka bir tuş seç.
- Client bulunamıyorsa: LoL standart dışı bir klasördeyse Raphael bir kez PowerShell ile bulur ve klasörü hatırlar; bulamazsa client'ı yeniden başlat.
- Yeni özellikleri göremiyorsan: Raphael'i `git clone` ve `npm start` ile kaynak koddan çalıştırıyorsan o kopya kendiliğinden güncellenmez. [Releases](https://github.com/canoca-dev/raphael/releases/latest) sayfasından kurulum dosyasıyla bir kez kur; anahtarın ve ayarların aynı kalır, bundan sonra yeni sürümler kendiliğinden gelir.

## Geliştirme

Kaynaktan çalıştırmak için [Node.js](https://nodejs.org) 22.12+ ve [Git](https://git-scm.com) gerekir:

```
git clone https://github.com/canoca-dev/raphael.git
cd raphael
npm install
npm start
```

Geliştirirken anahtar istenirse proje klasöründeki `.env` dosyasına da yazılabilir (`copy .env.example .env`); **Ayarlar**'a girilen anahtar önceliklidir.

```
npm test              # birim testleri
npm run typecheck     # tip kontrolü
npm run build && npm run e2e   # gerçek uygulamayı sahte client, oyun ve Riot API ile uçtan uca dener (Linux'ta: xvfb-run -a npm run e2e)
npm run preview:mock  # arayüzü tarayıcıda örnek veriyle aç (?mock=champ | loading | live | idle | nokey | expired, &overlay=1, &view=settings, &update=latest | downloading | ready | error | unsupported)
npm run dist          # Windows kurulum dosyası (Windows'ta), çıktı: release/
```

**Yeni sürüm yayınlamak:** main'e birleştirmek yeter. GitHub Actions Windows'ta test edip uçtan uca dener; geçerse kurulum dosyasını yeni sürüm olarak Releases'a koyar, kurulu uygulamalar saatte bir bakıp kendiliğinden günceller. Sürüm numarası `package.json`'daki ilk iki sayı ile main'deki commit sayısıdır (ör. `0.2.14`), elle artırmak gerekmez; büyük bir değişiklikte ilk iki sayıyı `package.json`'da artır (ör. `0.3.0`). Yenilikler, önceki sürümden bu yana birleşen PR başlıklarından yazılır. İstersen `v` ile başlayan bir etiketle (ör. `git tag v0.3.0 && git push origin v0.3.0`) elle de yayımlanabilir. Her PR'da da aynı testler Windows'ta çalışır ve kurulum dosyası Actions sayfasından indirilebilir.

| Klasör | İçerik |
| --- | --- |
| `src/main/engine.ts` | Uygulamanın beyni: client, oyun ve Riot API'yi okur, arayüze gidecek durumu üretir |
| `src/main/champselect.ts` | Seçim ekranı ve anonimlik kuralı |
| `src/shared/composition.ts`, `champtable.ts` | Kompozisyon analizi: kurallar, rol tahmini, tablo okuyucu |
| `data/champions.csv` | Şampiyon sınıf ve özellik tablosu ([açıklaması](data/README.md)) |
| `src/main/game.ts`, `live.ts` | Yükleme ekranı ve oyun içi veriler |
| `src/main/riot.ts`, `stats.ts` | Riot API istemcisi, hız sınırı, istatistik ve etiketler |
| `src/main/main.ts` | Electron pencereleri, sistem tepsisi, kısayollar, anahtar ve güncelleme |
| `src/main/settings.ts` | Ayarlar ve şifreli anahtar saklama |
| `src/main/updater.ts` | Otomatik güncelleme: denetleme, indirme, uygun anda kurma |
| `src/main/scanner/` | Dünya maçları tarayıcısı: arka plan işlemi (`worker.ts`), tarama ve yama sınırı (`scanner.ts`), kota (`ratelimit.ts`), veritabanı ve şema (`db.ts`), maçtan alan çıkarma (`extract.ts`), timeline sıkıştırma ve geri açma (`timeline.ts`) |
| `src/renderer` | React arayüzü |

### Bilinen sınırlar ve tahminler

- Seçim ekranı alan adları (`nameVisibilityType` gibi) gerçek client'ta doğrulanmadı; sahte client ile test edildi. Belirsiz durumda uygulama gizli kabul eder.
- Ejderha (5:00, sonra 5 dk), Baron (20:00, sonra 6 dk) ve Kadim Ejderha (6 dk) zamanları 2026 sezonuna göre; değişirse `src/main/live.ts` içindeki `OBJECTIVE_RULES`.
- Başkalarının son 5 maçına, senin son 10 maçına bakılır (API sınırı yüzünden).
- Şampiyon tablosunda sınıf, kitle kontrolü, ön saf ve hasar türü Riot'un verisinden geliyor; başlatma, ayırma, koruma, yıpratma ve alan etkisi elle verilmiş puanlar. Kompozisyon kuralları maç verisiyle henüz sınanmadı (Aşama 3b). Rakibin rolü tablodaki rol sırasından tahmin edilir.
- Seçim ekranında client 500 ms'de bir okunur (kuyruk ve grup bilgisi 5 saniyede bir).
- Kurulum dosyası imzalı değil; Windows ilk kurulumda uyarı gösterir. Güncellemeler uyarısız iner.
- Dünya tarayıcısı 29 Kasım 2026'dan beri gerçek Riot API'siyle çalışıyor; bölgelerin kotayı ayrı saydığını tarayıcı kendisi ölçtü. Ziyaret sırası, yeniden bakış ve kota payı kuralları ise yalnız sahte, kotayı katı uygulayan bir sunucuyla ve sanal saatle test edildi; saatlik hızları gerçek API'de henüz ölçülmedi. `challenges` alan adları Riot'un API şemasıyla, timeline biçimi herkese açık gerçek timeline örnekleriyle karşılaştırıldı. `RAPHAEL_DEBUG=1` ilk indirilen maçı ve timeline'ı `debug\world-match.json` ve `debug\world-timeline.json` olarak yazar.
- Yama günü, yamanın tarayıcının gördüğü ilk maçından hesaplanır; yama sunuculara birkaç saat arayla geldiği için en erken sunucunun başlangıcıdır. Bir sunucuda ilk indirilen maç eski yamadansa (oyuncu yamadan beri oynamadıysa), o sunucu yeni yamanın ilk maçı inene kadar eski yamayı güncel sayar.
- Tarama yeni başladığında oyuncu listeleri birkaç saat içinde tamamlanır; bu sürede inen maçlarda bazı oyuncuların kademesi henüz bilinmez (`elo_known` düşük kalır).

---

Raphael isn't endorsed by Riot Games and doesn't reflect the views or opinions of Riot Games or anyone officially involved in producing or managing Riot Games properties. Riot Games, and all associated properties are trademarks or registered trademarks of Riot Games, Inc.
