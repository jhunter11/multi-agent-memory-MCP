"""Count saved response text without model inference. Run with uv --with tiktoken."""
import json
import sys
from pathlib import Path

import tiktoken

folder = Path(sys.argv[1])
texts = json.loads((folder / "response-texts.json").read_text(encoding="utf-8"))
encoding = tiktoken.get_encoding("o200k_base")
counts = {key: len(encoding.encode(value, disallowed_special=())) for key, value in texts.items()}
report = {
    "tokenizer": encoding.name,
    "limits": "Response text only. Not Qwen token counts or end-to-end task cost. No model inference.",
    **counts,
    "compactPlusOneDetail": counts["compact"] + counts["detail"],
    "compactReductionPercent": round(100 * (1 - counts["compact"] / counts["full"]), 2),
}
(folder / "tokens.json").write_text(json.dumps(report, indent=2), encoding="utf-8")
print(json.dumps(report))
