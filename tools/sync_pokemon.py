"""ポケモンクイズ（easy-hayaoshi-quiz）の答えを、ことばスパイのお題 words_pokemon.js に写す。

使い方: python tools/sync_pokemon.py [easy-hayaoshi-quiz のフォルダ]
  既定は ../easy-hayaoshi-quiz 。クイズに問題が増えたら、これを回してコミットするだけ。
  向きは「クイズ → ことばスパイ」の一方通行。ことばスパイだけのお題はクイズに混ぜない。

デッキは3つに分ける（画面の「お題」で個別にオン・オフできる）:
  ポケモン（名前）  : 08_pokemon_dex.txt に出てくる答え
  ポケモン（わざ）  : 08_pokemon_moves*.txt / 08_pokemon_movedex.txt の答えのうち、名前でないもの
  ポケモン（その他）: 地方・人物・町・作品名など、残り全部
配列で書き出すので、空白入りや長い答えもそのまま入る（app.js は配列のデッキを区切らずに使う）。
"""
import glob, json, os, sys

here = os.path.dirname(os.path.abspath(__file__))
quiz = sys.argv[1] if len(sys.argv) > 1 else os.path.join(here, "..", "..", "easy-hayaoshi-quiz")
REAL_PEOPLE = {"松本梨香", "大谷育江", "田尻智", "増田順一", "石原恒和", "杉森建", "湯山邦彦"}
answers = {}  # 答え -> 出てきたファイル名の集合（出てきた順を保つ）
for f in sorted(glob.glob(os.path.join(quiz, "data", "*.txt"))):
    name = os.path.basename(f)
    for line in open(f, encoding="utf-8"):
        line = line.rstrip("\n")
        if not line or line.startswith("#"):
            continue
        c = line.split("|")
        if len(c) < 3 or c[0] == "削除":
            continue
        if name.startswith("08_pokemon") or c[0].startswith("ポケモン"):
            # 実在の人物（声優・作り手）はお題にしない（2026-12-06 本人の指示）
            if (c[0].endswith("/作り手") and ("誰" in c[1] or "人物" in c[1])) or "声優" in c[1] or c[2].strip() in REAL_PEOPLE:
                continue
            a = c[2].strip()
            if a:
                answers.setdefault(a, set()).add(name)

decks = {"ポケモン（名前）": [], "ポケモン（わざ）": [], "ポケモン（その他）": []}
for a, files in answers.items():
    if "08_pokemon_dex.txt" in files:
        decks["ポケモン（名前）"].append(a)
    elif any(x.startswith("08_pokemon_move") for x in files):
        decks["ポケモン（わざ）"].append(a)
    else:
        decks["ポケモン（その他）"].append(a)

out = ["// 自動生成（tools/sync_pokemon.py）。直接編集しない。元はポケモンクイズ（easy-hayaoshi-quiz）の答え。",
       "Object.assign(window.BUILTIN_DECKS, {"]
for k, v in decks.items():
    out.append(f"  {json.dumps(k, ensure_ascii=False)}: {json.dumps(v, ensure_ascii=False)},")
out.append("});\n")
open(os.path.join(here, "..", "words_pokemon.js"), "w", encoding="utf-8").write("\n".join(out))
for k, v in decks.items():
    print(f"{k}: {len(v)}語")
