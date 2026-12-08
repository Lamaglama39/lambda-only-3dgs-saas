# 設計

## 構成

![システム構成図](images/architecture.drawio.png)

| 役割 | 動かす場所 | コード |
| --- | --- | --- |
| 画面 | CloudFront + S3 | `apps/web/`(Vite、TypeScript、Spark) |
| WAF | CloudFront(マネージドルール、IP制御) | `terraform/waf.tf` |
| API | Web Functions | `apps/api/`(Node.js 24、Hono) |
| パイプラインの起動 | Event Functions | `apps/pipeline/src/start.py` |
| パイプラインの制御 | durable functions | `apps/pipeline/src/orchestrator.py` |
| フレーム抽出 | Event Functions(コンテナ) | `apps/pipeline/src/extract.py`(OpenCV、U²-Net) |
| カメラ位置推定 | Event Functions(コンテナ) | `apps/pipeline/src/sfm.py`(pycolmap、CPU) |
| 学習 | Managed Instances(GPU、g6.xlarge) | `apps/train/`(gsplat) |
| 変換(.ply → .sog) | Event Functions(コンテナ) | `apps/convert/`(splat-transform) |
| 切り抜きの編集 | MicroVMs | `apps/session/`(WebSocket) |
| インフラ | Terraform | `terraform/` |

## 処理の流れ

![アップロードから表示、編集までの流れ](images/flow.drawio.png)

1. ブラウザが動画をS3(`uploads/{sceneId}/video`)に署名付きPOSTで直接アップロードする
2. S3のイベントで`start`が動き、`orchestrator`を非同期で呼ぶ(実行名にsceneIdを使い、二重起動を防ぐ)
3. `orchestrator`が`extract` → `sfm` → `train`(callbackで待つ)→ `convert`の順に処理し、各段階の状態をDynamoDBに書く。GPUが使用中のときは、`train`の呼び出しが非同期呼び出しのキューで順番を待つ
4. ブラウザは5秒ごとに状態を取得し、終わったら.sogをSparkで表示する。最初の視点を一覧のサムネイルとして保存する
5. 編集を始めると、APIがシーンごとにMicroVMを起動し、ブラウザはWebSocketでつなぐ。保存すると切り抜いた`edited.sog`ができる。共有した相手も同じMicroVMにつなぎ、操作が全員に反映される

各段階で行うことは次のとおりです。

- **extract：** ブレの少ないフレームを選ぶ。「背景を消して物体だけにする」を選んだシーンは、フレームごとに物体の領域(マスク)をU²-Net(rembgが配布するONNX、Apache-2.0)で求め、ほかを黒にする
- **sfm：** カメラ位置を推定する。カメラの画像の下向きの平均を重力の向きとみなしてシーンを水平にし、カメラが中心を向いているか外を向いているかで、物体中心か自分中心かを判定して最初の視点を決める
- **train：** 30,000ステップ学習する(上限100万点)。8枚に1枚を学習に使わず、学習後にその画像とのPSNRをログに出す。画像ごとの明るさと色の補正、カメラ位置の微調整も学習する(出力には含めない)。マスクがあるシーンは、背景の色を毎回ランダムに変えて、背景にガウシアンが残らないようにする
- **convert：** .plyを.sogに変換する

## S3のキー

`uploads/`と`work/`は7日で消えます。

| キー | 内容 |
| --- | --- |
| `uploads/{sceneId}/video` | アップロードされた動画 |
| `work/{sceneId}/images/` | 抽出したフレーム |
| `work/{sceneId}/masks/` | 物体のマスク(「背景を消して物体だけにする」を選んだシーンだけ) |
| `work/{sceneId}/sfm/` | `cameras.json`、`points.npy`、歪み補正済みの画像(`images/`)とマスク(`masks/`) |
| `scenes/{sceneId}/output/` | `thumbnail.jpg`(動画のフレーム)、`preview.jpg`(ビューアの最初の視点)、`scene.ply`、`scene.sog`、`edited.sog`、`session-ops.json` |

## 制約

### 機能

- 課金、組織・テナントの管理、メール通知はない
- 共有はメールアドレスで指定した登録済みのユーザーだけ(招待やリンクでの共有はない)。権限は1種類(見る、ダウンロード、編集)で、閲覧だけの共有や所有者の譲渡はない
- 共有を外しても、その人が接続中の編集は、ウィンドウを閉じるまで続けられる(MicroVMのトークンを個別に取り消せないため)
- 学習は1件ずつ(GPUは1台)。同時に来たシーンは、Lambdaの非同期呼び出しのキューで順番を待つ(最大6時間)。順番は厳密な先着順ではない
- 学習が強制終了した(メモリ不足など)ときは、FAILEDになるまで最大7時間かかる(ハートビートの期限)
- 一覧のサムネイル(ビューアの最初の視点)は、シーンを初めてブラウザで開いたときに作る。開くまでは動画のフレームを出す
- 球面調和(SH)は学習でも変換でも使わない。色は視点によらず一定になる(CPUでのSHの圧縮が30万点で15分を超えるため。学習だけSHを使うと、表示で色の粒になる)
- 動画のトリミング、floaterの自動除去、回転した箱での切り抜きはない

### 運用とセキュリティ

- 暗号化はAWS管理のキーを使う(KMSのカスタマー管理キーは使わない)
- WAFのログ、VPCフローログ、S3アクセスログは取らない
- CodeBuildはdocker buildのため特権モードで動かす
- Managed Instancesはパブリックサブネットに置き、パブリックIPを付ける(NATゲートウェイを置かない)。インバウンドはセキュリティグループで全て拒否し、アウトバウンドは443番を0.0.0.0/0へ許可する
- APIのMicroVMの操作の権限は、リソースを絞っていない(MicroVMのARNが起動時に決まるため)
- MicroVMのWebSocketとS3の署名付きURLはCloudFrontを通らないので、WAFの対象外(トークンと署名で守る)
