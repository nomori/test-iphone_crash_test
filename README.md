# Canvas Memory Limit Crash Test (iPhone 16e 向け)

iPhone 16e（8GB RAM / A18 / iOS Safari・WebKit）のブラウザで `<canvas>` を開いた際に、メモリ上限（WebKit Canvas プール上限および OS の Jetsam によるタブ強制終了・再読み込み）を再現・計測するためのテストサイトです。

## なぜ普通の Canvas 描画だけでは iPhone 16e で落ちにくいのか

iPhone 16e は **8GB RAM** を搭載しており、さらに iOS には強力な **メモリ圧縮（Memory Compressor）** と **遅延割り当て** があります。
単色塗りつぶし（`fillRect`）や小さな Canvas の生成だけでは圧縮されてしまい、なかなかタブが落ちません。

このサイトでは以下を組み合わせて確実にメモリ上限へ到達させています。

1. **非圧縮ランダムノイズの書き込み**: 4KB ページ単位で異なる高エントロピーの乱数ピクセルを書き込み、iOS のメモリ圧縮・重複排除を回避
2. **安全サイズ（2048×2048 / 4096×4096）での複数確保**: WebKit の単一 Canvas 最大面積（16,777,216 px²）を超えないサイズで確実に確保
3. **2D Canvas + WebGL テクスチャ + ImageData の複合モード（デフォルト）**: WebKit の 2D Canvas 合計上限（約 384MB 付近）で新規 2D 描画が止まった後も、WebGL Canvas の GPU テクスチャ（`gl.finish()` で即コミット）とバッファで物理メモリを消費し続け、Jetsam によるクラッシュ／強制リロードまで到達
4. **クラッシュ直前ログの自動保存**: 毎ステップ到達メモリ量を `localStorage` に記録し、Safari が自動リロードした際に「前回何枚・何 MB で落ちたか」を画面に表示

## 使い方（iPhone 16e からアクセスする方法）

同じ Wi-Fi に接続した PC からローカルサーバーを起動して、iPhone 16e の Safari で `http://<PCのIPアドレス>:8080` を開いてください。

### Python がある場合

```powershell
python -m http.server 8080 --bind 0.0.0.0
```

### Node.js がある場合

```powershell
npx serve -l 8080 .
```

> 静的ファイル（`index.html`, `style.css`, `app.js`）のみで構成されているため、GitHub Pages や Cloudflare Pages 等へそのままデプロイして HTTPS で開くこともできます。

## URL パラメータ

| パラメータ | 値 | 説明 |
| --- | --- | --- |
| `auto` | `1` (既定) / `0` | `0` にすると自動開始せず手動開始（PC での確認に便利） |
| `instant` | `0` (既定) / `1` | `1` にすると 1 秒のカウントダウンなしで即座に開始 |
| `mode` | `hybrid` / `2d-retained` / `2d-pure` / `webgl-only` | メモリ消費モードを指定 |
| `size` | `1024` / `2048` / `4096` | 1 枚あたりの解像度を指定 |
| `interval` | `50` / `120` / `300` | 追加間隔（ms）を指定 |

例（開いた瞬間に 4096×4096 の複合モードで最速クラッシュさせる場合）:

```text
http://<PCのIPアドレス>:8080/?instant=1&mode=hybrid&size=4096&interval=50
```

例（純粋な 2D Canvas のみで WebKit の 384MB 制限を検証する場合）:

```text
http://<PCのIPアドレス>:8080/?auto=0&mode=2d-pure&size=2048
```
