# Şampiyon sınıf ve özellik tablosu

`champions.csv`, seçim ekranındaki kompozisyon analizinin dayandığı tablodur. GitHub'da açınca aranabilir bir tablo olarak görünür; Excel'de de açılır (UTF-8, virgülle ayrılmış).

**Durum (2026-11-28):** Data Dragon 16.23.1'deki 173 şampiyonun hepsinin bir satırı var. Sınıf, kitle kontrolü, ön saf ve hasar türü artık Riot'un kendi verisine dayanıyor (aşağıda "Kaynaklar"). Başlatma, ayırma, koruma, yıpratma, alan etkisi ve menzil için yayımlanmış bir kaynak bulunamadı; bunlar hâlâ bizim elle verdiğimiz puanlar. Kuralların hiçbiri maç verisiyle henüz sınanmadı. Aşama 3b'de her kural için "bu duruma düşen takımlar gerçekten daha az mı kazanıyor" diye bakılacak.

## Kaynaklar

| Sütun | Kaynak |
| --- | --- |
| `sınıf`, `ikinci sınıf` | LoL Wiki'nin [List of champions/Ratings](https://wiki.leagueoflegends.com/en-us/List_of_champions/Ratings) tablosu: Riot'un alt sınıf sistemi (171 şampiyon). Locke ve Zaahen o tabloda yok, onlarınki bizim tahminimiz. |
| `kitle kontrolü`, `ön saf` | Riot'un oyun istemcisindeki şampiyon puanları (Control ve Toughness, 1-3). Aynı tablodan alındı ve istemcinin kendi dosyasıyla 27 şampiyonda karşılaştırıldı: biri dışında hepsi aynı (Kai'Sa'nın kitle kontrolü istemcide 0, wiki'de 1; istemcininki kullanıldı). Locke ve Zaahen'inki doğrudan istemciden. |
| `hasar` | Bizim tablo ile wiki 150 şampiyonda aynı. Farklı olan 21 şampiyon istemcinin kendi hasar türü alanından (`tacticalInfo.damageType`) doğrulandı; wiki'nin hasar türü güvenilir değil (örneğin Akali'yi fiziksel yazıyor). `karma` yalnız istemcinin karma dediği 8 şampiyonda var. |
| `roller`, `menzil`, `başlatma`, `ayırma`, `koruma`, `yıpratma`, `alan etkisi` | Bizim elle verdiğimiz puanlar. Bu özellikler için Riot'un ya da bir sitenin yayımladığı bir puan bulunamadı. |

İstemci verisine [CommunityDragon](https://www.communitydragon.org/documentation/assets)'un oyun dosyası kopyasından bakıldı (`plugins/rcp-be-lol-game-data/global/default/v1/champions/<id>.json`). Aynı dosya oyun istemcisinin içinde de var; ileride uygulama bunu doğrudan senin istemcinden okuyabilir, böylece yeni çıkan şampiyonlar da kendiliğinden gelir.

## Sütunlar

| Sütun | Anlamı |
| --- | --- |
| `id`, `anahtar` | Riot'un şampiyon numarası ve Data Dragon kimliği. Değiştirme. |
| `ad` | İngilizce ad, yalnız okumayı kolaylaştırmak için. Uygulama Türkçe adı Data Dragon'dan alır. |
| `sınıf`, `ikinci sınıf` | Riot'un alt sınıf sistemi (aşağıda). İkinci sınıf isteğe bağlı. |
| `roller` | Oynandığı roller, en sık oynanan başta, `/` ile ayrılır: `üst`, `orman`, `orta`, `alt`, `destek`. |
| `hasar` | Ağırlıklı hasar türü: `fiziksel`, `büyü` ya da `karma`. |
| `menzil` … `alan etkisi` | 0-3 arası puanlar (aşağıda). |
| `kitle kontrolü`, `ön saf` | Riot'un 1-3 puanları (aşağıda). |
| `not` | Serbest açıklama. |

## Sınıflar

| Sınıf | Ekranda | Takıma kattığı | Örnek |
| --- | --- | --- | --- |
| Vanguard | Öncü tank | Başlatma, ön saf | Alistar, Leona, Malphite |
| Warden | Koruyucu tank | Koruma, ayırma | Braum, Shen, Poppy |
| Catcher | Yakalayıcı | Tek hedef yakalama | Thresh, Blitzcrank, Morgana |
| Enchanter | Güçlendirici | Koruma, iyileştirme | Janna, Lulu, Nami |
| Juggernaut | Juggernaut | Ön saf, yakın dövüş hasarı | Darius, Garen, Sett |
| Diver | Dalıcı | Arka safa dalma | Vi, Jarvan IV, Camille |
| Burst | Patlama büyücüsü | Tek hedef patlama | Syndra, Annie, Orianna |
| Battlemage | Savaş büyücüsü | Sürekli büyü hasarı | Cassiopeia, Ryze, Swain |
| Artillery | Topçu büyücü | Uzaktan yıpratma | Xerath, Vel'Koz, Ziggs |
| Marksman | Nişancı | Sürekli fiziksel hasar | Jinx, Caitlyn, Zeri |
| Assassin | Suikastçı | Arka safa patlama | Zed, Talon, Kha'Zix |
| Skirmisher | Düellocu | Yakın dövüşte uzun dayanma | Fiora, Yasuo, Master Yi |
| Specialist | Özel | Kendine özgü | Azir, Singed, Teemo |

## Puanlar

| Sütun | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| `menzil` | yakın dövüş | kısa menzilli (Graves, Kennen) | normal menzilli | uzun menzil (Xerath, Caitlyn, Jhin) |
| `başlatma` | yok | koşullu, zayıf | tek yetenekle girip kontrol | takım kavgası başlatır (Malphite, Amumu, Leona) |
| `ayırma` | yok | az | iyi (itme, duvar, alan yavaşlatma) | çok güçlü (Janna, Poppy, Gragas) |
| `koruma` | yok | az | iyi (kalkan, iyileştirme ya da taşıyıcının yanında kontrol) | çok güçlü (Lulu, Braum, Taric) |
| `yıpratma` | yok | az | iyi | çok güçlü (Xerath, Jayce, Nidalee) |
| `alan etkisi` | tek hedef | az | iyi | kavgayı değiştiren alan (Amumu, Orianna, Miss Fortune) |
| `kitle kontrolü` (Riot) | (yalnız Kai'Sa) | düşük | orta | yüksek |
| `ön saf` (Riot) | | kırılgan | orta (Fiora, Darius, Vi) | dayanıklı (tanklar, Garen, Aatrox) |

## Hangi kural neyi kullanıyor

Eşikler `src/shared/composition.ts` içindeki `RULES`'ta. Toplamlar takımdaki şampiyonların puanlarının toplamıdır (en fazla 15).

| Uyarı | Kullandığı sütunlar | Ne zaman |
| --- | --- | --- |
| Takımında ön saf yok | ön saf | En az 3 şampiyon, kimsede 3 yok ve 2 olan en çok bir şampiyon |
| Kavgayı başlatacak şampiyon az | başlatma | En az 4 şampiyon, toplam 3'ün altında ve kimsede 3 yok |
| Kitle kontrolü az | kitle kontrolü | En az 4 şampiyon, kimsede 3 yok ve 2 olan en çok bir şampiyon |
| Hasarınızın çoğu fiziksel/büyü | hasar, sınıf | En az 3 şampiyon, kaba payın %75'i tek tür. Tank ve güçlendiricilerin hasarı az sayılır |
| Rakip kavgayı kolay başlatır | başlatma (rakip), ayırma + koruma (biz) | Rakipte 6 ve üstü, bizde 5'in altı |
| Rakipte suikastçı ya da dalıcı | sınıf | Sınıfı Assassin ya da Diver olan 2 ve üstü rakip |
| Rakip uzaktan yıpratıyor | yıpratma (rakip), başlatma (biz) | Rakipte 6 ve üstü, bizde 5'in altı |
| Rakip destek erken başlatabilir | sınıf, roller | Rakip destek (tahmin) Vanguard ya da Catcher, bizimki Enchanter |
| Rakibin hasarının çoğu fiziksel/büyü | hasar, sınıf | Rakipte en az 3 şampiyon, %75 tek tür |

Rakibin rolleri seçim ekranında verilmez. Veri gelene kadar `roller` sütunundaki sıradan tahmin edilir: beş şampiyonun beş role olası bütün dağılımlarına bakılır. İkinci ihtimal de güçlüyse ekranda "üst ya da orman" yazar.

## Gözden geçirirken

Yanlış gördüğün satırı söylemen yeter, örneğin "Sett başlatma 2 olmalı". Riot'tan gelen sütunları (sınıf, kitle kontrolü, ön saf) değiştirmek de serbest, ama önce elle verilen sütunlara bakmak daha verimli. En az emin olduklarım:

- **Yeni şampiyonlar:** Locke (26.13) ve Zaahen (25.23) wiki tablosunda yok. Kitle kontrolü ve ön saf istemciden geldi, sınıfları ve diğer puanları bizim tahminimiz.
- **Elle verilen puanlar:** başlatma, ayırma, koruma, yıpratma ve alan etkisi. Hiçbir kaynakla karşılaştırılamadı.
- **Hasar türü:** gerçek oran builde göre değişiyor (Kai'Sa, Jax, Corki gibi). Aşama 2'de maç verisinden hesaplanacak.

Yeni bir şampiyon çıkınca uygulama onu seçim ekranında "tabloda yok" diye gösterir ve günlüğe yazar; tabloya bir satır eklenir. Tabloda yazım hatası olan satır atlanır ve günlüğe yazılır, diğerleri çalışmaya devam eder.
