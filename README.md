# 超九巴（PWA 版）

九巴／龍運、港鐵接駁巴士（K 車）、城巴、嶼巴到站時間，無廣告、無遊戲、無推廣。成個程式喺手機瀏覽器本地行，**無後端伺服器**。

## 功能

- **主頁／收藏**：收藏路線＋車站，一開就睇到站分鐘；已收藏會顯示金色 ★ 已收藏
- **搜尋**：鍵盤打路線（例如 1A、968），唔存在嘅鍵會變灰
- **鄰近**：定位搵最近車站；或者用車站編號搜尋（先打兩個英文字母，之後自動轉數字鍵盤，例如 MK900）
- **規劃**：打起點同終點（地名搜尋／現在位置／地圖撳位），推介巴士路線（唔包港鐵／輕鐵／電車／渡輪），撳巴士嗰行開路線頁睇即時 ETA
- **路線頁**：地圖＋車站時間線，撳車站睇頭三班 ETA、車資同車站編號
- 等候分鐘每 5 秒自動更新，向下取整（剩 5 分 59 秒顯示 5 分鐘，唔會報大）

## 私隱

- **GPS 主要喺你部手機本地運算**，用嚟計最近車站；唯一例外係鄰近頁地圖畫步行路線嗰陣，你嘅座標同所選車站座標會傳去 OpenStreetMap 嘅步行路線服務（`routing.openstreetmap.de`）計點行過去，只喺鄰近頁開住嗰陣，唔喺嗰頁就唔會傳
- 收藏同最近搜尋只存喺你部手機（localStorage），唔會上傳
- 到站時間直接由手機向政府開放數據 `data.etabus.gov.hk` 同 `rt.data.gov.hk` 攞，只傳路線／車站編號
- 地圖圖磚來自 OpenStreetMap，佢會見到你睇緊邊個車站附近嘅地圖同你嘅 IP（同所有用地圖嘅網站一樣）
- **規劃頁例外，要講清楚**：打地名嗰陣，你打嘅地名文字會傳去 **Photon（Komoot 嘅地名搜尋服務）**；撳「搜尋巴士路線」嗰陣，起點同終點座標會傳去 **Transitous** 路線規劃服務。如果用「現在位置」做起點，你當時嘅座標會包含喺嗰次搜尋入面。撳規劃結果「路程」嗰陣，路線會畫喺規劃頁地圖上面，直達卡嘅步行段起訖座標會傳去步行路線服務（`routing.openstreetmap.de`）畫線；地圖上面你嘅即時位置只喺手機本地顯示，唔會傳出去。唔用規劃頁就唔會傳任何嘢；呢啲服務都只係收到嗰次查詢，程式無加任何追蹤／分析
- 無廣告、無分析、無追蹤

## 數據用量

首次開啟會下載路線＋車站目錄約 1.4MB，之後快取喺手機 24 小時。
每 5 秒更新 ETA 每次約 1–8KB（視乎畫面），等車睇幾分鐘只係幾十至百幾 KB。
地圖圖磚開一次約 100–400KB，唔會每 5 秒重載。

## 部署去 GitHub Pages

1. 喺 GitHub 開一個新 repository（例如 `bus-eta-pwa`），Public
2. 將程式碼推上 repo（icon PNG 由 GitHub Actions workflow 自動生成，唔使入 repo）
3. Repo → Settings → Pages → Source 揀 `GitHub Actions`
4. 等一兩分鐘，網址會係 `https://<你個GitHub名>.github.io/bus-eta-pwa/`
5. 將條 link share 俾親友就得，唔使佢哋有 GitHub 帳戶

之後想更新：改完檔案再上傳／push，親友下次開 app 就會自動攞新版。

## 親友點安裝（Android）

1. 用 **Chrome** 開條 link
2. 撳右上角 ⋮ → **安裝應用程式**（或者「加到主畫面」）
3. 主畫面會多個「超九巴」icon，之後撳 icon 就全屏開，同普通 app 一樣
4. 第一次入「鄰近」頁，Chrome 會問定位權限，撳允許先搵到附近車站（唔允許都可以用車站編號搜尋）

唔同型號 Android 都得，只要 Chrome 版本唔太舊。唔安裝、淨係用瀏覽器開都用得。

## 資料來源

- 路線／車站／到站時間：運輸署開放數據 `data.etabus.gov.hk`（九巴／龍運 ETA）
- 港鐵接駁巴士（K 車、506）：ETA 由 `rt.data.gov.hk` 港鐵巴士 API 攞；路線／車站／座標／車資係港鐵開放數據 CSV（`opendata.mtr.com.hk`），預先生成 `data/mtr-bus.json` 包喺檔案入面
- 城巴／嶼巴：路線目錄同 ETA 由 `rt.data.gov.hk` 開放 API 即時攞，目錄快取喺手機 24 小時
- 車站編號（MK900 嗰類）同車資：九巴網站 `search.kmb.hk`，因為佢只有 HTTP、瀏覽器喺 HTTPS 頁面唔可以直接攞，所以預先生成咗 `data/stop-codes.json` 包喺檔案入面
- 地圖：OpenStreetMap + Leaflet
- 路線頁地圖線形：運輸署「巴士路線」（FB_ROUTE_LINE）經空間數據共享平台（CSDI Portal）發布嘅官方路線走向，預先生成 `data/lines/`（index＋16 個 bucket，入路線頁先載入對應 bucket）。數據由香港特別行政區政府及 CSDI Portal 提供，知識產權屬政府／有關機構所有。線形係政府公布嘅路線走向，唔係即時 GPS 軌跡，臨時改道未必即時反映；港鐵接駁巴士無公布線形，嗰啲路線地圖保留車站直線連接
- 路線規劃：Transitous（`api.transitous.org`，社群營運嘅 MOTIS 服務）；地名搜尋：Photon（Komoot，`photon.komoot.io`）

## 現時限制（2026-12-17）

- **車站編號覆蓋 5,833／6,766 個站（86.2%）**：其餘主要係港島聯營站同部分機場落客站，來源本身無編號，嗰啲站唔會顯示編號，寧缺勿估
- 車站編號同車資係預先生成嘅種子檔（`data/stop-codes.json`），唔會自動更新；九巴改站／改車資後要人手重跑 `tools/generate-seed.py` 再上傳
- 支援九巴／龍運、港鐵接駁巴士（K 車）、城巴、嶼巴；無 club1933 積分等官方帳戶功能
- 港鐵接駁巴士路線／車站種子檔（`data/mtr-bus.json`）唔會自動更新，港鐵改線後要人手重跑 `tools/generate-mtr-seed.py`
- 城巴無車資資料（開放 API 唔提供），路線頁唔顯示車資；嶼巴同港鐵巴士有車資
- 「鄰近」頁包括九巴、港鐵巴士、城巴同嶼巴車站（城巴／嶼巴站表係預先逐條線爬政府 API 砌成 seed，每約 45 日自動更新）；喺九巴站頁唔會顯示同站嘅其他公司班次
- ETA 來自政府開放數據，準確度同官方 App1933 可能差約一分鐘；分鐘向下取整，寧願報細唔報大
- 地圖用 Leaflet CDN，首次開路線頁要上網載入；地圖圖磚唔入離線快取
- 收藏只存各自手機，換手機／清瀏覽器資料會唔見，唔會同步
- 「規劃」推介分兩部分：Transitous 按時間表推算嘅方案（唔係即時到站時間，亦唔保證同 Google Maps 一樣；Transitous 係社群服務，唔保證長期在線），同埋用手機入面九巴／港鐵巴士／城巴／嶼巴站數據即時計嘅「直達」卡（步行距離＋估算車程＋下一班即時 ETA）。Transitous 嘅香港數據可能漏咗部分營運商（例如港鐵接駁巴士 K 車），所以直達路線會另外補上；九巴直達配對用車站編號，本身無編號嘅站（約 13.8%）配唔到。規劃入面 Transitous 方案嘅車站名同目的地係英文（數據源無中文），撳入路線頁先有中文站名同即時 ETA；專線小巴方案唔會顯示

## 更新車站編號／車資種子檔

耐唔耐（例如幾個月一次，或者九巴改站）喺電腦行：

```bash
cd bus-pwa
python3 tools/generate-seed.py
```

會重新生成 `data/stop-codes.json`，再上傳去 GitHub 就得。
生成器會用站名核對先寫入編號，對唔上嘅唔會亂估。

## 檔案

| 檔案 | 用途 |
|---|---|
| `index.html` / `style.css` / `app.js` | 程式本體（無 build step） |
| `manifest.webmanifest` / `sw.js` / `icons/` | PWA 安裝同離線快取（只快取程式同種子檔，ETA 永遠即時攞） |
| `data/stop-codes.json` | 車站編號＋車資種子檔 |
| `data/mtr-bus.json` | 港鐵接駁巴士路線／車站種子檔 |
| `tools/generate-seed.py` | 重新生成九巴種子檔 |
| `tools/generate-mtr-seed.py` | 重新生成港鐵巴士種子檔 |
| `data/lines/` | 官方路線線形（index＋bucket） |
| `tools/generate-route-lines.py` | 重新生成路線線形（需 pyogrio、shapely、pyproj） |
| `tools/test-eta.js` | ETA 計算測試（`node tools/test-eta.js`） |
