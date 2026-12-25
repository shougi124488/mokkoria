# YOLO 枠の確認と修正（ブラウザ版）

動画からキルバナーの少し前の場面を画像に切り出し、YOLO モデルが描いた枠を直して保存するツールです。
**Python もサーバーも要りません。** 推論も動画の解析もブラウザの中だけで行い、動画や画像はどこにも送りません。

## 使い方

- **PC で使う**：フォルダごと展開して `index.html` をダブルクリックします。
- **GitHub Pages で使う**：下の手順で公開し、できた URL を開きます。

Chrome か Edge の新しい版を使ってください。NVIDIA などの GPU が使えれば自動で使い、なければ CPU で動きます。

1. **動画を画像に**：動画を追加し、バナーの出る範囲をドラッグで囲んで「範囲の中をテンプレにする」→「全部の動画を解析」
2. **枠を直す**：左ドラッグで追加、右クリックで削除、← → で前後の画像へ（自動で保存）

動画は mp4 / mov / mkv / webm に対応しています（映像が H.264 なら確実です）。avi と wmv は mp4 に変換してください。

## 保存先

右上の「保存先」で選べます。

- **ブラウザの中**（最初の設定）：閲覧データを消すと一緒に消えます。終わったら「学習用データを書き出す（ZIP）」で保存してください。
- **PC のフォルダ**（Chrome / Edge）：選んだフォルダの `images` と `labels` を直接読み書きします。

ラベルは YOLO 形式で、番号は 0=enemy, 1=head, 2=ally, 3=highlight です。

## GitHub Pages で公開する

1. GitHub で新しいリポジトリを作ります。
2. 「uploading an existing file」を開き、このフォルダの**中身**（`index.html`、`src`、`assets` など）をまとめてドラッグし、「Commit changes」を押します。
3. リポジトリの Settings → Pages で、Branch を `main`、フォルダを `/ (root)` にして Save を押します。
4. 数分待つと、`https://ユーザー名.github.io/リポジトリ名/` で開けます。

公開リポジトリに置くと、**モデルも誰でもダウンロードできます**（画像・動画・ラベルは含まれません）。

## モデルを替える

「枠を直す」の右下にある「別のモデル（.onnx）に替える」から選びます。
`best.pt` はそのままでは使えないので、学習した PC で変換します。

    yolo export model=best.pt format=onnx dynamic=True

選んだモデルは、そのブラウザだけが覚えます。

## 使っているもの

- [ONNX Runtime Web](https://github.com/microsoft/onnxruntime)（MIT License）
- [Mediabunny](https://github.com/Vanilagy/mediabunny)（Mozilla Public License 2.0）
- 同梱モデルは Ultralytics YOLO で学習したものです（[AGPL-3.0](https://ultralytics.com/license)）
