"""
Builds a comprehensive, multi-layered Taiwan Stock Market Sector & Concept Group database
inside stock_db/tw_stocks.db and exports both stock_db/market_groups.json and public/data/market_groups.json.

Upgrades:
  1. Expanded 21 core market themes with curated, research-backed sub-categories (subgroups).
  2. Automatic role/supply-chain sub-grouping across Official Industries, Electronics Sub-Industries,
     Concept Groups, and ETF Classifications (e.g. 航運業 -> 貨櫃 / 散裝 / 航空 / 物流倉儲 / 造船航太).
  3. Includes latest daily OHLC + prev_close from tw_stocks.db in public/data/market_groups.json so the
     Sector Quote Board renders real daily candlestick shapes ("當日K棒") immediately and updates live.
"""

import concurrent.futures
import json
import os
import re
import sqlite3
import time
import urllib.parse
import urllib.request
from datetime import datetime, timedelta, timezone

TZ = timezone(timedelta(hours=8))
HEADERS = {"User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36"}

BASE_DIR = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
DB_PATH = os.path.join(BASE_DIR, "stock_db", "tw_stocks.db")
OUT_JSON = os.path.join(BASE_DIR, "stock_db", "market_groups.json")
PUBLIC_OUT_JSON = os.path.join(BASE_DIR, "public", "data", "market_groups.json")

# ---------------------------------------------------------------------------
# 1. Research-backed 2025-2026 Core Themes with Fine-Grained Subgroups
# ---------------------------------------------------------------------------
CURATED_THEME_TREE = {
    "貨櫃與散裝航運": [
        ("貨櫃航運", ["2603", "2609", "2615"]),
        ("散裝航運", ["2606", "2637", "2605", "2612", "2617", "5608", "2641", "2601", "2614"]),
        ("海空物流與承攬倉儲", ["2636", "5609", "2607", "2608", "5607", "8367", "2643", "2613", "2642", "2611"]),
    ],
    "航空雙雄與旅遊航空": [
        ("航空客貨運", ["2618", "2610", "2646", "6757"]),
        ("航太維修與高鐵陸運", ["2645", "2634", "2630", "2633"]),
    ],
    "AI伺服器與機櫃BBU": [
        ("AI伺服器ODM組裝", ["2317", "2382", "3231", "6669", "2356", "2376", "2377", "2357", "2324", "3706"]),
        ("伺服器滑軌與機殼", ["2059", "6584", "8210", "3013", "6117", "5425", "3693", "3032"]),
        ("BBU備援電池與高瓦電源", ["2308", "2301", "6781", "3211", "4931", "3323", "6558", "3625", "5309", "6282", "3003", "2476"]),
    ],
    "矽光子/CPO": [
        ("晶圓平台與封裝測試", ["2330", "3711", "6451", "6257", "6223", "3265"]),
        ("雷射磊晶與光晶片", ["3081", "2455", "3105", "8086", "4991"]),
        ("光通訊模組與光纖陣列", ["3363", "3450", "4979", "6442", "3163", "4977", "4908", "4903", "6530", "6190"]),
    ],
    "CoWoS先進封裝與設備": [
        ("CoWoS晶圓與封測", ["2330", "3711", "2449", "6239", "3374", "6451"]),
        ("濕製程/貼合/點膠設備", ["3131", "3583", "6187", "6640", "5443", "2467", "3413", "6664", "8027"]),
        ("探針卡與測試介面", ["6515", "6510", "6223", "6683", "6525"]),
        ("無塵室廠務與載具耗材", ["3680", "2404", "6196", "6139", "5536", "6691", "1560", "8028", "4755", "4749", "4772", "1773", "1717", "1711", "6613"]),
    ],
    "散熱與液冷": [
        ("水冷板與散熱模組", ["3017", "3324", "3653", "3483", "6230", "3338", "6591"]),
        ("CDU/快接頭/熱交換與風扇", ["8996", "6805", "6125", "2421", "6275", "3071", "1587", "2486"]),
        ("液冷機櫃與電源整合", ["2308", "2301", "3013", "8210", "6117"]),
    ],
    "IC設計核心": [
        ("AI ASIC與矽智財(IP)", ["3661", "3443", "3035", "3529", "6533", "6643", "8227", "6462", "8054"]),
        ("手機SoC與網通BMC", ["2454", "5274", "2379", "4919", "6906"]),
        ("高速傳輸與介面IC", ["5269", "4966", "6756", "6104", "6411", "6531"]),
        ("面板驅動與觸控感測", ["3034", "3592", "4961", "3545", "8016", "6732", "2458", "3227", "3014"]),
        ("電源管理與MCU", ["6415", "8081", "6138", "3588", "6799", "2436", "4968", "6202", "6679", "5272"]),
    ],
    "ABF載板與CCL銅箔基板": [
        ("ABF載板", ["3037", "8046", "3189", "4958"]),
        ("CCL銅箔基板", ["2383", "6274", "6213", "6672", "1303"]),
        ("AI伺服器HDI/高多層PCB", ["2368", "3044", "2313", "2367", "5469", "3715", "5439", "8155", "6278"]),
        ("上游玻纖布/銅箔/鑽針", ["1815", "8358", "1802", "5475", "5340", "8021", "4989"]),
    ],
    "記憶體/DRAM/NAND": [
        ("DRAM/Flash製造與晶圓", ["2408", "2344", "2337", "6770", "6531", "3006", "5351"]),
        ("NAND/SSD控制IC", ["8299", "6485", "8054"]),
        ("記憶體模組與通路", ["3260", "4967", "2451", "8271", "5289", "8088", "8112", "4973"]),
        ("記憶體封測", ["6239", "2329", "8150", "8110", "2441"]),
    ],
    "重電與強韌電網": [
        ("重電變壓器與配電盤", ["1519", "1513", "1503", "1514", "1504", "2371", "1529"]),
        ("高壓電線電纜", ["1609", "1608", "1605", "1618", "1612", "1616", "1603", "1615"]),
        ("綠能儲能/風電/售電", ["6869", "6873", "6806", "6994", "9958", "4733", "3576", "6443", "6244"]),
    ],
    "晶圓代工與矽晶圓特化": [
        ("晶圓代工", ["2330", "2303", "5347", "6770"]),
        ("矽晶圓與化合物半導體", ["6488", "5483", "6182", "3532", "3707", "3016"]),
        ("先進製程特用化學品", ["4749", "4772", "1773", "4755", "4768", "5234"]),
    ],
    "封測族群": [
        ("主流與高階封測OSAT", ["3711", "2449", "6239", "3264", "6257", "6147", "8150", "2441", "3374"]),
        ("測試介面與探針卡", ["6515", "6510", "6223", "6683", "6525"]),
    ],
    "機器人與智慧自動化": [
        ("精密傳動/減速機/螺桿", ["2049", "4576", "1597", "4540", "4583", "4571", "2233", "1590"]),
        ("機器視覺與AI控制", ["2359", "2374", "3019", "2464", "8374", "6215", "2308", "7750"]),
        ("工業電腦與CNC工具機", ["2395", "6166", "6414", "8234", "6188", "4526", "1559", "1583"]),
    ],
    "軍工航太與無人機": [
        ("無人機與航電光學", ["8033", "5371", "3019", "5438", "6928", "4916", "7402", "5222"]),
        ("航太機體與發動機零件", ["2634", "2645", "2630", "4572", "4541", "8222", "6829", "3004", "5009", "1584", "5284"]),
        ("國艦國造與軍工造船", ["2208", "6753"]),
    ],
    "低軌衛星與高速網通": [
        ("射頻微波與衛星天線終端", ["3491", "3105", "3138", "6285", "2312", "3311"]),
        ("衛星PCB/CCL與800G網通", ["2313", "2367", "2383", "2368", "2345", "5388", "3596", "3704", "6216"]),
    ],
    "光學鏡頭與面板/電子紙": [
        ("高階光學鏡頭", ["3008", "3406", "3019", "3362", "2374", "4976", "3441"]),
        ("面板顯示與電子紙", ["8069", "3481", "2409", "6116", "3141"]),
        ("LED與MicroLED", ["3714", "2393", "3591", "3437"]),
    ],
    "生技醫療與CDMO/新藥": [
        ("新藥研發", ["6446", "6919", "4743", "6550", "4162", "4147", "4174", "1760"]),
        ("CDMO委託製造與製藥", ["6472", "1795", "6589", "4726", "4746", "4105", "1720", "3705", "4114"]),
        ("隱形眼鏡與高階醫材", ["6491", "1565", "6782", "6747", "4736", "4129", "4126", "4107"]),
        ("保健醫美與藥局通路", ["8436", "1707", "4137", "6469", "4175"]),
    ],
    "金融金控與銀行證券租賃": [
        ("壽險與大型金控", ["2881", "2882", "2883", "2891", "2887"]),
        ("公股與銀行金控", ["2886", "2884", "2890", "2885", "2892", "2880", "5880", "2889"]),
        ("獨立商銀與企銀", ["5876", "2801", "2834", "2812", "2809", "2838", "2845", "2897", "2836", "2849"]),
        ("證券期貨與產險再保", ["6005", "6024", "6023", "2855", "6016", "6015", "6026", "2850", "2851", "2832", "2852", "2816"]),
        ("租賃融資", ["5871", "9941", "6592"]),
    ],
    "車用AM/電動車與運動製鞋": [
        ("北美汽車AM碰撞件", ["1319", "6605", "1522", "1524", "1587", "3346"]),
        ("電動車與車用零組件", ["3665", "6279", "4551", "2231", "1536", "2228", "2207", "2201", "2204"]),
        ("運動製鞋與機能紡織", ["9904", "9910", "6890", "6768", "9802", "1476", "1477", "9938", "1307"]),
    ],
    "營建/鋼鐵/觀光餐飲": [
        ("建商與營造工程", ["2542", "5522", "2548", "5534", "2520", "2540", "2539", "6177", "2535", "2546", "2515"]),
        ("鋼鐵煉鋼與鋼構扣件", ["2002", "2006", "2027", "8415", "2015", "9958", "2014", "2031", "2211", "2034"]),
        ("觀光飯店與旅行社", ["2707", "2731", "2739", "2748", "5706", "2745", "2722", "2704"]),
        ("連鎖餐飲集團", ["2727", "2753", "2729", "1268", "2752", "2723", "2755", "2751"]),
    ],
    "資安/系統整合與數位遊戲": [
        ("資安防護與系統整合", ["7765", "6690", "3029", "6811", "6214", "2468", "6163", "6112", "4953"]),
        ("數位遊戲與娛樂平台", ["3293", "5478", "6180", "3546", "6111", "4994"]),
    ],
}

# Verified dividend cadence for High-Yield ETFs (supplemented by ETF name heuristics)
ETF_MONTHLY_HY = {
    "00929", "00939", "00940", "00946", "00934", "00936", "00943", "00944", "00900", "00961",
}
ETF_BIMONTHLY_HY = {"00930", "00907"}
ETF_QUARTERLY_HY = {
    "0056", "00878", "00919", "00713", "00918", "00915", "00701", "00730", "00731", "00891",
    "00894", "00901", "00912", "00921", "00927", "00932",
}

# Domain sub-partitioning rules for Official Industries & Yahoo Groups
DOMAIN_SUB_RULES = {
    "航運業": [
        ("貨櫃航運", {"2603", "2609", "2615"}),
        ("散裝航運", {"2606", "2637", "2605", "2612", "2617", "5608", "2641", "2601", "2614"}),
        ("航空客貨運", {"2618", "2610", "2646", "6757"}),
        ("海空物流與倉儲", {"2636", "5609", "2607", "2608", "5607", "8367", "2643", "2613", "2642", "2611"}),
        ("造船航太與鐵路", {"2208", "6753", "2634", "2645", "2630", "2633"}),
    ],
    "金融保險": [
        ("壽險與大型金控", {"2881", "2882", "2883", "2891", "2887"}),
        ("公股與銀行金控", {"2886", "2884", "2890", "2885", "2892", "2880", "5880", "2889"}),
        ("獨立商銀與企銀", {"5876", "2801", "2834", "2812", "2809", "2838", "2845", "2897", "2836", "2849"}),
        ("產險與再保", {"2850", "2851", "2832", "2852", "2816"}),
        ("證券期貨與租賃保經", {"6005", "6024", "6023", "2855", "6016", "6015", "6026", "6020", "6021", "6028", "5878", "5871", "9941", "6592"}),
    ],
    "半導體業": [
        ("晶圓代工與矽晶圓", {"2330", "2303", "5347", "6770", "6488", "5483", "6182", "3532", "3707", "3016"}),
        ("記憶體製造與IC", {"2408", "2344", "2337", "8299", "3006", "5351", "6531", "6485"}),
        ("AI ASIC/矽智財/BMC", {"3661", "3443", "3035", "3529", "6533", "6643", "8227", "6462", "8054", "5274"}),
        ("晶片設計與驅動電源", {"2454", "2379", "3034", "3592", "4961", "3545", "8016", "6732", "2458", "3227", "5269", "4966", "6415", "8081", "6138", "4919", "4968", "3588", "2436", "6202"}),
        ("封裝測試與介面", {"3711", "2449", "6239", "3264", "6257", "6147", "8150", "2441", "3374", "6451", "6515", "6510", "6223", "6683", "6525", "8110", "2329"}),
        ("功率/化合物/設備材料", {"3105", "8086", "2455", "3081", "3131", "3583", "6187", "6640", "3680", "1560", "8028", "4749", "4772"}),
    ],
    "光電業": [
        ("光學鏡頭元件", {"3008", "3406", "3019", "3362", "2374", "4976", "3441"}),
        ("面板與電子紙", {"3481", "2409", "6116", "8069", "3141"}),
        ("LED與背光照明", {"3714", "2393", "3591", "3437", "6168", "2426"}),
        ("光電設備與雷射模組", {"5371", "3563", "6706", "5443", "3669"}),
    ],
    "觀光餐旅": [
        ("連鎖餐飲品牌", {"2727", "2753", "2729", "1268", "2752", "2723", "2755", "2751", "2732", "2740", "7708", "7757"}),
        ("觀光飯店渡假村", {"2707", "2704", "2739", "2748", "2722", "2701", "2702", "2705", "2706", "2712", "5703", "5704", "2736"}),
        ("旅行社與旅遊", {"2731", "5706", "2745", "6961", "2734", "2743"}),
    ],
    "鋼鐵工業": [
        ("高爐/電爐煉鋼與盤價", {"2002", "2006", "2015", "2014", "2023", "2028"}),
        ("鋼構/離岸風電/建築鋼", {"9958", "2211", "2010", "2013", "2031"}),
        ("不鏽鋼與通路扣件", {"2027", "8415", "2034", "2020", "5007", "5009", "2009", "2030", "2032", "2038"}),
    ],
    "生技醫療業": [
        ("新藥研發", {"6446", "6919", "4743", "6550", "4162", "4147", "4174", "1760", "4128", "4157", "4180", "6492"}),
        ("CDMO與學名/原料藥", {"6472", "1795", "6589", "4726", "4746", "4105", "1720", "3705", "4114", "1752", "4123", "4167"}),
        ("隱形眼鏡與精密醫材", {"6491", "1565", "6782", "6747", "4736", "4129", "4126", "4107", "4104", "4133", "4155", "4163", "4745", "6733"}),
        ("保健醫美與藥局通路", {"8436", "1707", "4137", "4190", "6469", "4175", "1783", "6535"}),
    ],
    "建材營造": [
        ("全國及北台灣推案建商", {"2542", "5522", "2548", "5534", "2520", "2540", "2501", "1808", "2545", "2547", "2505", "2511", "2534"}),
        ("中南部與區域建商", {"2539", "6177", "2537", "2524", "5512", "5531", "5508", "5515", "1442"}),
        ("專業營造與公共工程", {"2535", "2546", "2515", "2597", "5519", "9907", "2516", "5521"}),
    ],
    "電機機械": [
        ("重電與配電設備", {"1519", "1513", "1503", "1514", "1504", "1529", "1512", "1517"}),
        ("機器人傳動與氣動元件", {"2049", "4576", "1597", "4540", "4583", "4571", "1590", "7750"}),
        ("工具機與自動化設備", {"4526", "1559", "1583", "4532", "4533", "4566", "1582", "1541"}),
        ("熱交換與航太/車用精密件", {"8996", "1587", "4541", "4572", "8222", "4551", "1536", "1522", "1524", "1584"}),
    ],
    "電子零組件業": [
        ("ABF載板與CCL基板", {"3037", "8046", "3189", "4958", "2383", "6274", "6213", "6672"}),
        ("HDI與多層PCB板", {"2368", "3044", "2313", "2367", "5469", "3715", "5439", "8155", "6278", "2355"}),
        ("散熱與機構連接件", {"3017", "3324", "3653", "3483", "2421", "6805", "2059", "6584", "3003", "3665", "6279", "3533", "3023"}),
        ("電源供應與BBU電池", {"2308", "2301", "6781", "3211", "4931", "6282", "6176"}),
        ("被動元件與材料", {"2327", "2492", "2456", "2478", "6173", "3026", "1815", "8358", "8021"}),
    ],
    "電腦及週邊設備業": [
        ("AI伺服器ODM與代工", {"2382", "3231", "6669", "2356", "2324", "3706", "2353", "2301"}),
        ("品牌PC與電競主機板", {"2357", "2376", "2377", "2365", "6150"}),
        ("伺服器機殼與機櫃", {"8210", "3013", "6117", "5425", "3693"}),
        ("工業電腦與POS系統", {"2395", "6166", "6414", "8234", "3416", "6579", "5258", "6206", "3577"}),
        ("記憶體模組與週邊", {"3260", "2451", "4967", "8271", "5289", "2385", "4915", "2375", "3005"}),
    ],
    "通信網路業": [
        ("800G高速交換與網通設備", {"2345", "5388", "3596", "6285", "3704", "2332", "6216", "2419"}),
        ("矽光子與光通訊", {"3081", "3363", "3450", "4979", "6442", "3163", "4977", "4908", "4903", "6530"}),
        ("低軌衛星與微波射頻", {"3491", "3138", "3311", "4906", "6142"}),
        ("電信三雄", {"2412", "3045", "4904"}),
    ],
    "其他電子業": [
        ("EMS代工與集團龍頭", {"2317", "2312", "2360", "2354"}),
        ("半導體/先進封裝設備", {"3131", "3583", "6187", "6640", "2404", "6196", "6139", "3413", "6664", "2467", "8027"}),
        ("連接器/線束與測試模組", {"3665", "6191", "6201", "8091", "6691"}),
    ],
    "資訊服務業": [
        ("資安防護", {"7765", "6690", "3029", "6811", "6112"}),
        ("系統整合與雲端AI", {"6214", "2468", "6163", "2471", "2453", "2480", "4953", "6140", "6752"}),
    ],
    "運動休閒": [
        ("運動製鞋代工", {"9904", "9910", "6890", "6768", "9802"}),
        ("自行車與健身器材", {"9914", "9921", "1515", "1736", "5306", "8462"}),
        ("高爾夫與戶外用品", {"8924", "8928", "6670", "8938", "9938"}),
    ],
    "機器人/智慧機械": [
        ("精密減速機與滾珠螺桿", {"2049", "4576", "1597", "4540", "4583", "4571", "2233", "1590"}),
        ("視覺感測與系統整合", {"2359", "2374", "3019", "2464", "8374", "6215", "6188", "2308", "7750"}),
        ("工業電腦與工具機", {"2395", "6166", "6414", "8234", "4526", "1559", "1583"}),
    ],
    "AI人工智慧": [
        ("晶圓/IP/IC核心", {"2330", "2454", "3661", "3443", "3529", "5274", "3035"}),
        ("AI伺服器與機殼散熱", {"2317", "2382", "3231", "6669", "2356", "2376", "3017", "3324", "3653", "8210", "2059", "2308"}),
        ("CPO/PCB/網通與軟體", {"2383", "3037", "2368", "2345", "3081", "3363", "4979", "6214", "6811", "2395", "2359"}),
    ],
    "PCB": [
        ("ABF載板", {"3037", "8046", "3189", "4958"}),
        ("CCL銅箔基板與上游", {"2383", "6274", "6213", "6672", "1815", "8358", "8021", "4989"}),
        ("AI伺服器/衛星/HDI板", {"2368", "3044", "2313", "2367", "5469", "3715", "5439", "8155", "6278", "2355"}),
    ],
    "IC設計服務": [
        ("AI ASIC與矽智財IP", {"3661", "3443", "3035", "3529", "6533", "6643", "8227", "6462", "8054"}),
        ("旗艦SoC/網通/BMC", {"2454", "5274", "2379", "4919", "6906"}),
        ("高速傳輸介面IC", {"5269", "4966", "6756", "6104", "6411", "6531", "8299"}),
        ("驅動/觸控/感測IC", {"3034", "3592", "4961", "3545", "8016", "6732", "2458", "3227"}),
        ("電源管理與MCU", {"6415", "8081", "6138", "3588", "6799", "2436", "4968", "6202", "5272"}),
    ],
}


def fetch_text(url, timeout=20):
    req = urllib.request.Request(url, headers=HEADERS)
    with urllib.request.urlopen(req, timeout=timeout) as r:
        return r.read().decode("utf-8", errors="replace")


def fetch_yahoo_category_definitions():
    html = fetch_text("https://tw.stock.yahoo.com/class")
    sections = [
        ("ELECTRONICS_INDUSTRY", "電子細分產業", "電子產業"),
        ("CONCEPT_STOCK", "概念族群", "概念股"),
        ("CONSORTIUM_STOCK", "集團股", "集團股"),
    ]
    defs = []
    for sec_id, group_type, cat_label in sections:
        pos = html.find(f'id="{sec_id}"')
        if pos < 0:
            continue
        end_pos = html.find('id="', pos + 20)
        chunk = html[pos:end_pos] if end_pos > pos else html[pos : pos + 35000]
        links = re.findall(r'href="(/class-quote\?[^"]+)"[^>]*>([^<]+)<', chunk)
        seen_names = set()
        for href, name in links:
            clean_name = name.strip()
            if not clean_name or clean_name in seen_names:
                continue
            seen_names.add(clean_name)
            qs = urllib.parse.parse_qs(urllib.parse.urlparse(href.replace("&amp;", "&")).query)
            cat_name = qs.get("category", [clean_name])[0]
            lbl_name = qs.get("categoryLabel", [cat_label])[0]
            defs.append((group_type, clean_name, cat_name, lbl_name))
    return defs


def fetch_yahoo_group_members(item):
    group_type, display_name, cat_name, cat_label = item
    codes = []
    offset = 0
    for _ in range(15):
        u = (
            f"https://tw.stock.yahoo.com/_td-stock/api/resource/StockServices.getClassQuotes;"
            f"categoryName={urllib.parse.quote(cat_name)};"
            f"categoryLabel={urllib.parse.quote(cat_label)};offset={offset}"
        )
        for attempt in range(3):
            try:
                data = json.loads(fetch_text(u, timeout=15))
                lst = data.get("list") or []
                for row in lst:
                    sym = str(row.get("symbol") or "")
                    code = sym.split(".")[0].strip().upper()
                    if code:
                        codes.append(code)
                pg = data.get("pagination") or {}
                nxt = pg.get("nextOffset")
                if not nxt:
                    return group_type, display_name, sorted(set(codes))
                offset = int(nxt)
                break
            except Exception:
                time.sleep(0.4 * (attempt + 1))
        else:
            break
    return group_type, display_name, sorted(set(codes))


def classify_etf(code, name):
    n = str(name or "").upper()
    if code.endswith("A") and "主動" in n:
        return "ETF-主動式"
    if any(k in n for k in ["正2", "反1", "2X", "1X", "槓桿", "反向", "期", "黃金", "原油", "石油", "白銀", "黃豆", "銅", "美元", "日圓", "恐慌", "VIX"]):
        return "ETF-槓桿反向與期貨"
    if any(k in n for k in ["債", "公債", "美債", "公司債", "投等", "高收債", "金融債", "ESG債"]):
        return "ETF-債券/美債"
    if any(k in n for k in ["高股息", "高息", "優息", "息利", "高填息", "永續高息", "動能高息", "領息"]):
        return "ETF-高股息"
    if any(k in n for k in ["美國", "標普", "S&P", "那斯達克", "NASDAQ", "費半", "道瓊", "羅素", "全球", "日本", "東證", "日經", "歐洲", "印度", "越南", "中國", "陸股", "深中小", "上證", "滬深", "香港", "恆生", "恒生", "韓", "太空", "跨國", "FANG", "科技巨頭"]):
        return "ETF-海外美股全球"
    if any(k in n for k in ["半導體", "AI", "科技", "5G", "電動車", "智能車", "電池", "通訊", "晶片", "台灣IC", "IC設計", "關鍵半導體", "創新科技", "機器人", "數位"]):
        return "ETF-科技半導體AI"
    if any(k in n for k in ["台灣50", "50", "100", "市值", "藍籌", "旗艦", "領袖", "龍頭", "卓越50", "加權", "中型", "中小"]):
        return "ETF-市值權值"
    if "主動" in n:
        return "ETF-主動式"
    return "ETF-其他與主題"


def build_etf_subgroups(g_name, sorted_codes, all_stocks):
    buckets = {}

    def put(label, code):
        buckets.setdefault(label, []).append(code)

    for c in sorted_codes:
        name = str(all_stocks[c]["name"] or "").upper()
        if g_name == "ETF-高股息":
            if c in ETF_MONTHLY_HY or "月配" in name or "高息成長" in name or "高息動能" in name:
                put("月配高股息", c)
            elif c in ETF_BIMONTHLY_HY:
                put("雙月配高股息", c)
            elif c in ETF_QUARTERLY_HY or "ESG" in name or "永續" in name or "填息" in name or "低波" in name or "精選" in name:
                put("季配高股息", c)
            else:
                put("其他高股息", c)
        elif g_name == "ETF-債券/美債":
            if "20年" in name or "25年" in name or "15年" in name:
                if "美債" in name or "公債" in name or "美國政府" in name:
                    put("長天期美債(20年+)", c)
                else:
                    put("長天期投等/公司債", c)
            elif any(k in name for k in ["1-3", "3-5", "7-10", "0-1", "1-5", "短", "中期"]):
                put("短中期美債/公債", c)
            elif "金融債" in name:
                put("金融債ETF", c)
            elif "非投" in name or "高收" in name:
                put("非投資等級債", c)
            elif "投等" in name or "公司債" in name or "電信債" in name or "科技債" in name:
                put("投資級公司債", c)
            else:
                put("其他債券", c)
        elif g_name == "ETF-海外美股全球":
            if any(k in name for k in ["美", "標普", "S&P", "那斯達克", "NASDAQ", "費半", "道瓊", "羅素", "FANG"]):
                put("美股/費半/那斯達克", c)
            elif any(k in name for k in ["日", "東證", "日經", "歐洲"]):
                put("日本/歐洲市場", c)
            elif any(k in name for k in ["中國", "陸", "深", "上證", "滬深", "香港", "恆生", "恒生"]):
                put("中港股市", c)
            else:
                put("全球/亞太/印度越南", c)
        elif g_name == "ETF-槓桿反向與期貨":
            if any(k in name for k in ["黃金", "原油", "石油", "白銀", "黃豆", "銅", "美元", "日圓", "恐慌", "VIX", "期"]):
                put("商品與匯率期貨", c)
            elif "反" in name or "1X" in name:
                put("反向避險(反1)", c)
            elif "美" in name or "債" in name or "陸" in name or "日" in name or "恒" in name or "恆" in name:
                put("海外/債券槓桿", c)
            else:
                put("台股正2槓桿", c)
        elif g_name == "ETF-科技半導體AI":
            if any(k in name for k in ["半導體", "IC", "晶片"]):
                put("純半導體/IC設計", c)
            elif any(k in name for k in ["電動車", "智能車", "電池", "機器人"]):
                put("電動車/機器人", c)
            else:
                put("AI與科技成長", c)
        elif g_name == "ETF-市值權值":
            if any(k in name for k in ["50", "領袖", "旗艦", "龍頭", "藍籌"]):
                put("台灣50與大型權值", c)
            else:
                put("中小型與市值增強", c)

    if len(buckets) <= 1:
        return []
    return [{"name": k, "codes": v} for k, v in buckets.items() if v]


def build_subgroups(g_type, g_name, sorted_codes, all_stocks):
    if g_type == "熱門核心題材" and g_name in CURATED_THEME_TREE:
        valid_set = set(sorted_codes)
        subs = []
        for sub_name, sub_codes in CURATED_THEME_TREE[g_name]:
            clean = [c for c in sub_codes if c in valid_set]
            if clean:
                subs.append({"name": sub_name, "codes": clean})
        return subs

    if g_type == "ETF分類":
        return build_etf_subgroups(g_name, sorted_codes, all_stocks)

    rules = DOMAIN_SUB_RULES.get(g_name)
    if rules:
        assigned = set()
        subs = []
        code_set = set(sorted_codes)
        for sub_name, match_set in rules:
            matched = [c for c in sorted_codes if c in match_set and c not in assigned]
            if matched:
                assigned.update(matched)
                subs.append({"name": sub_name, "codes": matched})
        leftover = [c for c in sorted_codes if c not in assigned and c in code_set]
        if leftover and subs:
            subs.append({"name": f"其他{g_name.replace('業', '')}", "codes": leftover})
        if len(subs) >= 2:
            return subs

    return []


def load_latest_daily_ohlc(conn):
    """Fetch latest daily OHLC and previous trading day's close for every stock in tw_stocks.db."""
    ohlc_map = {}
    rows = conn.execute(
        """
        WITH ranked AS (
            SELECT code, date, open, high, low, close,
                   ROW_NUMBER() OVER (PARTITION BY code ORDER BY date DESC) AS rn
            FROM daily_prices
        )
        SELECT code,
               MAX(CASE WHEN rn = 1 THEN open END) AS o1,
               MAX(CASE WHEN rn = 1 THEN high END) AS h1,
               MAX(CASE WHEN rn = 1 THEN low END) AS l1,
               MAX(CASE WHEN rn = 1 THEN close END) AS c1,
               MAX(CASE WHEN rn = 1 THEN date END) AS d1,
               MAX(CASE WHEN rn = 2 THEN close END) AS prev_c
        FROM ranked
        WHERE rn <= 2
        GROUP BY code
        """
    ).fetchall()
    for code, o1, h1, l1, c1, d1, prev_c in rows:
        ohlc_map[code] = {
            "open": round(float(o1), 4) if o1 is not None else None,
            "high": round(float(h1), 4) if h1 is not None else None,
            "low": round(float(l1), 4) if l1 is not None else None,
            "close": round(float(c1), 4) if c1 is not None else None,
            "date": d1 or "",
            "prev_close": round(float(prev_c), 4) if prev_c is not None else None,
        }
    return ohlc_map


def main():
    conn = sqlite3.connect(DB_PATH)
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS market_groups (
            group_id TEXT PRIMARY KEY,
            group_type TEXT NOT NULL,
            group_name TEXT NOT NULL,
            member_count INTEGER DEFAULT 0
        )
        """
    )
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS stock_group_map (
            group_id TEXT NOT NULL,
            code TEXT NOT NULL,
            PRIMARY KEY (group_id, code)
        )
        """
    )
    conn.execute("CREATE INDEX IF NOT EXISTS idx_sgm_code ON stock_group_map(code);")

    latest_ohlc = load_latest_daily_ohlc(conn)
    all_stocks = {}
    for code, name, ex, ic, iname, lclose, ldate, bcount in conn.execute(
        "SELECT code, name, exchange, industry_code, industry_name, last_close, last_date, bar_count FROM stocks"
    ).fetchall():
        o_info = latest_ohlc.get(code, {})
        close_v = o_info.get("close") if o_info.get("close") is not None else lclose
        all_stocks[code] = {
            "code": code,
            "name": name,
            "exchange": ex,
            "industry_code": ic,
            "industry_name": iname,
            "last_close": close_v,
            "last_date": o_info.get("date") or ldate or "",
            "open": o_info.get("open") if o_info.get("open") is not None else close_v,
            "high": o_info.get("high") if o_info.get("high") is not None else close_v,
            "low": o_info.get("low") if o_info.get("low") is not None else close_v,
            "prev_close": o_info.get("prev_close") if o_info.get("prev_close") is not None else close_v,
            "bar_count": bcount,
        }

    groups_dict = {}

    def add_member(g_type, g_name, code):
        if code not in all_stocks:
            return
        gid = f"{g_type}:{g_name}"
        if gid not in groups_dict:
            groups_dict[gid] = {
                "group_id": gid,
                "group_type": g_type,
                "group_name": g_name,
                "codes": set(),
            }
        groups_dict[gid]["codes"].add(code)

    # 1. Official 36 TWSE/TPEx industries + ETF fine-grained classes
    for code, s in all_stocks.items():
        add_member("官方產業", s["industry_name"], code)
        if s["industry_code"] == "ETF":
            add_member("ETF分類", classify_etf(code, s["name"]), code)

    # 2. Fetch Yahoo TW 35 Electronics + 101 Concepts + 65 Consortiums (fallback to existing DB if network issue)
    try:
        defs = fetch_yahoo_category_definitions()
        print(f"從 Yahoo 股市取得 {len(defs)} 個細分產業／概念／集團定義，同步最新成分股...", flush=True)
        with concurrent.futures.ThreadPoolExecutor(max_workers=8) as ex:
            results = list(ex.map(fetch_yahoo_group_members, defs))
        for g_type, g_name, codes in results:
            for c in codes:
                add_member(g_type, g_name, c)
    except Exception as e:
        print(f"[警告] Yahoo 抓取失敗 ({e})，沿用 SQLite 既有分類名單...", flush=True)
        for gid, g_type, g_name, code in conn.execute(
            """
            SELECT mg.group_id, mg.group_type, mg.group_name, sgm.code
            FROM market_groups mg
            JOIN stock_group_map sgm ON mg.group_id = sgm.group_id
            WHERE mg.group_type IN ('電子細分產業', '概念族群', '集團股')
            """
        ).fetchall():
            add_member(g_type, g_name, code)

    # 3. Merge expanded 21 curated 2025-2026 core themes with subgroups
    for g_name, sub_list in CURATED_THEME_TREE.items():
        for _sub_name, sub_codes in sub_list:
            for c in sub_codes:
                add_member("熱門核心題材", g_name, c)

    # Persist updated groups to SQLite
    conn.execute("DELETE FROM market_groups;")
    conn.execute("DELETE FROM stock_group_map;")
    group_rows = []
    map_rows = []
    for gid, g in groups_dict.items():
        if not g["codes"]:
            continue
        group_rows.append((gid, g["group_type"], g["group_name"], len(g["codes"])))
        for c in sorted(g["codes"]):
            map_rows.append((gid, c))

    conn.executemany(
        "INSERT INTO market_groups (group_id, group_type, group_name, member_count) VALUES (?, ?, ?, ?)",
        group_rows,
    )
    conn.executemany(
        "INSERT INTO stock_group_map (group_id, code) VALUES (?, ?)",
        map_rows,
    )
    conn.commit()

    # Build full DB JSON & compact public frontend JSON (with subgroups + daily OHLC!)
    by_type = {}
    public_categories = {}
    subgrouped_total = 0

    for gid, g in groups_dict.items():
        if not g["codes"]:
            continue
        t = g["group_type"]
        g_name = g["group_name"]
        sorted_codes = sorted(g["codes"])
        subgroups = build_subgroups(t, g_name, sorted_codes, all_stocks)
        if subgroups:
            subgrouped_total += 1
        members = [all_stocks[c] for c in sorted_codes]
        by_type.setdefault(t, []).append(
            {
                "group_id": gid,
                "group_name": g_name,
                "member_count": len(members),
                "subgroups": subgroups,
                "stocks": members,
            }
        )
        item_pub = {
            "id": gid,
            "name": g_name,
            "codes": sorted_codes,
        }
        if subgroups:
            item_pub["subgroups"] = subgroups
        public_categories.setdefault(t, []).append(item_pub)

    cat_order = ["熱門核心題材", "官方產業", "電子細分產業", "概念族群", "集團股", "ETF分類"]
    for t in by_type:
        by_type[t].sort(key=lambda x: (-x["member_count"], x["group_name"]))
    for t in public_categories:
        public_categories[t].sort(key=lambda x: (-len(x["codes"]), x["name"]))

    out_payload = {
        "generated_at": datetime.now(tz=TZ).strftime("%Y-%m-%d %H:%M:%S"),
        "total_stocks": len(all_stocks),
        "total_groups": len(group_rows),
        "total_mappings": len(map_rows),
        "subgrouped_groups": subgrouped_total,
        "categories": {
            t: {
                "group_count": len(by_type[t]),
                "groups": by_type[t],
            }
            for t in cat_order
            if t in by_type
        },
    }
    with open(OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(out_payload, f, ensure_ascii=False, indent=2)

    # Compact public JSON: stocks[code] = [code, name, is_otc, close, date, open, high, low, prev_close]
    compact_stocks = {}
    for c, s in sorted(all_stocks.items()):
        is_otc = 1 if s["exchange"] == "上櫃" else 0
        compact_stocks[c] = [
            c,
            s["name"],
            is_otc,
            s["last_close"],
            s["last_date"],
            s["open"],
            s["high"],
            s["low"],
            s["prev_close"],
        ]

    public_payload = {
        "generated_at": out_payload["generated_at"],
        "total_stocks": len(compact_stocks),
        "total_groups": len(group_rows),
        "subgrouped_groups": subgrouped_total,
        "stocks": compact_stocks,
        "categories": {t: public_categories[t] for t in cat_order if t in public_categories},
    }
    with open(PUBLIC_OUT_JSON, "w", encoding="utf-8") as f:
        json.dump(public_payload, f, ensure_ascii=False, separators=(",", ":"))

    pub_size = os.path.getsize(PUBLIC_OUT_JSON)
    print(f"\n[DONE] 已建立細分版台股市場族群資料庫：")
    print(f"       總族群數：{len(group_rows)} 個（含子分類族群：{subgrouped_total} 組），總對應：{len(map_rows):,} 筆")
    for t in cat_order:
        if t in by_type:
            sub_cnt = sum(1 for x in by_type[t] if x["subgroups"])
            print(f"       - {t}: {len(by_type[t])} 組 (其中 {sub_cnt} 組具細分子類)")
    print(f"       公開精簡檔：{PUBLIC_OUT_JSON} ({pub_size:,} bytes)")
    conn.close()


if __name__ == "__main__":
    main()
