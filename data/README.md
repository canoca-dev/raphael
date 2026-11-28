# Şampiyon sınıf ve özellik tablosu

`champions.csv`, seçim ekranındaki kompozisyon analizinin dayandığı tablodur. GitHub'da açınca aranabilir bir tablo olarak görünür; Excel'de de açılır (UTF-8, virgülle ayrılmış).

**Durum:** İlk taslak, elle yazıldı (2026-11-28). Data Dragon 16.23.1'deki 173 şampiyonun hepsinin bir satırı var. Puanlar bizim tahminimiz; maç verisiyle henüz sınanmadı. Aşama 3b'de her kural için "bu duruma düşen takımlar gerçekten daha az mı kazanıyor" diye bakılacak ve tablo düzeltilecek.

## Sütunlar

| Sütun | Anlamı |
| --- | --- |
| `id`, `anahtar` | Riot'un şampiyon numarası ve Data Dragon kimliği. Değiştirme. |
| `ad` | İngilizce ad, yalnız okumayı kolaylaştırmak için. Uygulama Türkçe adı Data Dragon'dan alır. |
| `sınıf`, `ikinci sınıf` | Riot'un alt sınıf sistemi (aşağıda). İkinci sınıf isteğe bağlı. |
| `roller` | Oynandığı roller, en sık oynanan başta, `/` ile ayrılır: `üst`, `orman`, `orta`, `alt`, `destek`. |
| `hasar` | Ağırlıklı hasar türü: `fiziksel`, `büyü` ya da `karma`. |
| `menzil` … `ön saf` | 0-3 arası puanlar (aşağıda). |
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

## Puanlar (0-3)

| Sütun | 0 | 1 | 2 | 3 |
| --- | --- | --- | --- | --- |
| `menzil` | yakın dövüş | kısa menzilli (Graves, Kennen) | normal menzilli | uzun menzil (Xerath, Caitlyn, Jhin) |
| `başlatma` | yok | koşullu, zayıf | tek yetenekle girip kontrol | takım kavgası başlatır (Malphite, Amumu, Leona) |
| `ayırma` | yok | az | iyi (itme, duvar, alan yavaşlatma) | çok güçlü (Janna, Poppy, Gragas) |
| `koruma` | yok | az | iyi (kalkan, iyileştirme ya da taşıyıcının yanında kontrol) | çok güçlü (Lulu, Braum, Taric) |
| `yıpratma` | yok | az | iyi | çok güçlü (Xerath, Jayce, Nidalee) |
| `kitle kontrolü` | yok ya da çok az | az (yavaşlatma) | bir sert kontrol | birden çok sert kontrol |
| `alan etkisi` | tek hedef | az | iyi | kavgayı değiştiren alan (Amumu, Orianna, Miss Fortune) |
| `ön saf` | kırılgan | biraz dayanıklı | dayanıklı savaşçı | tank |

## Hangi kural neyi kullanıyor

Eşikler `src/shared/composition.ts` içindeki `RULES`'ta. Toplamlar takımdaki şampiyonların puanlarının toplamıdır (en fazla 15).

| Uyarı | Kullandığı sütunlar | Ne zaman |
| --- | --- | --- |
| Takımında ön saf yok | ön saf | En az 3 şampiyon, toplam 4'ün altında ve kimsede 3 yok |
| Kavgayı başlatacak şampiyon az | başlatma | En az 4 şampiyon, toplam 3'ün altında ve kimsede 3 yok |
| Kitle kontrolü az | kitle kontrolü | En az 4 şampiyon, toplam 4'ün altında |
| Hasarınızın çoğu fiziksel/büyü | hasar, sınıf | En az 3 şampiyon, kaba payın %75'i tek tür. Tank ve güçlendiricilerin hasarı az sayılır |
| Rakip kavgayı kolay başlatır | başlatma (rakip), ayırma + koruma (biz) | Rakipte 6 ve üstü, bizde 5'in altı |
| Rakipte suikastçı ya da dalıcı | sınıf | Sınıfı Assassin ya da Diver olan 2 ve üstü rakip |
| Rakip uzaktan yıpratıyor | yıpratma (rakip), başlatma (biz) | Rakipte 6 ve üstü, bizde 5'in altı |
| Rakip destek erken başlatabilir | sınıf, roller | Rakip destek (tahmin) Vanguard ya da Catcher, bizimki Enchanter |
| Rakibin hasarının çoğu fiziksel/büyü | hasar, sınıf | Rakipte en az 3 şampiyon, %75 tek tür |

Rakibin rolleri seçim ekranında verilmez. Veri gelene kadar `roller` sütunundaki sıradan tahmin edilir: beş şampiyonun beş role olası bütün dağılımlarına bakılır. İkinci ihtimal de güçlüyse ekranda "üst ya da orman" yazar.

## Gözden geçirirken

Yanlış gördüğün satırı söylemen yeter, örneğin "Sett ön saf 3 olmalı" ya da "Zilean Enchanter olsun". En az emin olduğum satırlar:

- **Yeni şampiyonlar:** Locke (26.13) ve Zaahen (25.23) kitleri tek bir haber kaynağından okundu; Yunara'nın kiti az biliniyor.
- **Sınıfı tartışmalı olanlar:** Cho'Gath, Graves, Twisted Fate, Zilean, Ambessa, Mel, Hwei, Aurora, Sylas, Lillia, Viego, Kayn. Bunlar Riot'un belgelediği sınıftan farklı olabilir.
- **Hasar türü karma olanlar:** Ezreal, Kai'Sa, Corki, Jax, Shen, Ornn, Volibear, Warwick gibi şampiyonlarda gerçek oran builde göre değişiyor; Aşama 2'de maç verisinden hesaplanacak.

Yeni bir şampiyon çıkınca uygulama onu seçim ekranında "tabloda yok" diye gösterir ve günlüğe yazar; tabloya bir satır eklenir. Tabloda yazım hatası olan satır atlanır ve günlüğe yazılır, diğerleri çalışmaya devam eder.
