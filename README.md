# Lambda Splat

スマホで撮った動画から3D Gaussian Splatting(3DGS)のシーンを作り、ブラウザで見て、切り抜きを編集できるSaaSです。
コードを動かす場所は、すべてLambda(Event Functions、Managed Instances、durable functions、Web Functions、MicroVMs)にしています。

## 構成

![システム構成図](assets/architecture.drawio.png)

| 役割 | 動かす場所 | ディレクトリ |
| --- | --- | --- |
| 画面 | CloudFront + S3 | `apps/web/`(Vite、TypeScript、Spark) |
| WAF | CloudFront(マネージドルール、IP制御) | `terraform/waf.tf` |
| API | Web Functions | `apps/api/`(Node.js 24、Hono) |
| パイプラインの起動 | Event Functions | `apps/pipeline/src/start.py` |
| パイプラインの制御 | durable functions | `apps/pipeline/src/orchestrator.py` |
| フレーム抽出 | Event Functions(コンテナ) | `apps/pipeline/src/extract.py`(OpenCV) |
| カメラ位置推定 | Event Functions(コンテナ) | `apps/pipeline/src/sfm.py`(pycolmap、CPU) |
| 学習 | Managed Instances(GPU、g6.xlarge) | `apps/train/`(gsplat) |
| 変換(.ply → .sog) | Event Functions(コンテナ) | `apps/convert/`(splat-transform) |
| 切り抜きの編集 | MicroVMs | `apps/session/`(WebSocket) |
| インフラ | Terraform | `terraform/` |

処理の流れは次のとおりです。

![アップロードから表示、編集までの流れ](assets/flow.drawio.png)

1. ブラウザが動画をS3(`uploads/{sceneId}/video`)に署名付きPOSTで直接アップロードする
2. S3のイベントで`start`が動き、`orchestrator`を非同期で呼ぶ(実行名にsceneIdを使い、二重起動を防ぐ)
3. `orchestrator`が`extract` → `sfm` → `train`(callbackで待つ)→ `convert`の順に処理し、各段階の状態をDynamoDBに書く。GPUが使用中のときは、`train`の呼び出しが非同期呼び出しのキューで順番を待つ
4. ブラウザは5秒ごとに状態を取得し、終わったら.sogをSparkで表示する。最初の視点を一覧のサムネイルとして保存する
5. 編集を始めると、APIがシーンごとにMicroVMを起動し、ブラウザはWebSocketでつなぐ。保存すると切り抜いた`edited.sog`ができる。共有した相手も同じMicroVMにつなぎ、操作が全員に反映される

S3のキーは次のとおりです。`uploads/`と`work/`は7日で消えます。

| キー | 内容 |
| --- | --- |
| `uploads/{sceneId}/video` | アップロードされた動画 |
| `work/{sceneId}/images/` | 抽出したフレーム |
| `work/{sceneId}/sfm/` | 歪み補正済みの画像、`cameras.json`、`points.npy` |
| `scenes/{sceneId}/output/` | `thumbnail.jpg`(動画のフレーム)、`preview.jpg`(ビューアの最初の視点)、`scene.ply`、`scene.sog`、`edited.sog`、`session-ops.json` |

## 必要なもの

- Terraform 1.14以上(Terraform actionsを使うため)
- uv、Python 3.13
- Node.js 24以上
- AWSの認証情報と、東京リージョンでGPU(Running On-Demand G and VT instances)のクォータ
- AWS CLI(ログインするユーザーを作るときに使う)

## ローカルでのテスト

```bash
make install
make test
```

- `pipeline`のテストは、合成した画像と動画でOpenCVとpycolmapを実際に動かす(SfMまで20秒ほど)
- `train`のテストは、GPUを使わない部分(SSIM、PLYの書き出し、データの読み込み)と、gsplatを偽物に差し替えた学習ループを確かめる。gsplat本体はGPUがないと動かないので、学習の結果はデプロイ後に確かめる
- `convert`のテストは、実際のsplat-transformで.plyを.sogに変換し、箱での切り抜きを確かめる
- `session`のテストはローカルのポートでサーバーを立てる。Claude Codeのサンドボックスでは`sandbox.network.allowLocalBinding: true`が必要

## デプロイ

```bash
make build
cd terraform
terraform init
terraform apply
```

最初は`deploy_gpu_function = false`(既定値)のまま作ります。GPUのクォータが承認されたら、学習関数を作ります。

```bash
terraform apply -var deploy_gpu_function=true
```

コンテナイメージは、`terraform apply`の中でCodeBuildがビルドします(Terraform actionsの`aws_codebuild_start_build`)。
学習のイメージは、土台(`apps/train/base.Dockerfile`。torch、依存、gsplat)と、学習のコード(`apps/train/Dockerfile`)に分けてビルドします。
土台はgsplatのCUDA拡張をコンパイルするので約90分かかりますが、土台と依存を変えない限り作り直しません。学習のコードだけの変更は数分で終わります。

### アクセスの制限(WAF)

画面とAPIはCloudFrontのWAFを通ります。AWSのマネージドルール(IPレピュテーション、コアルールセット、既知の悪い入力)と、IPごとのレート制限(5分に1,000リクエスト)をかけます。

既定では、`terraform apply`を実行した端末のグローバルIPからだけアクセスできます(`allow_my_ip = true`)。IPは`https://checkip.amazonaws.com`で取得するので、端末のIPが変わったら`terraform apply`をやり直します。
ほかのIPも許可するときは`allowed_cidrs`に、制限しないときは`allow_my_ip = false`にして`allowed_cidrs`を空にします。

```hcl
# terraform.tfvars
allow_my_ip   = true
allowed_cidrs = ["203.0.113.0/24"]
```

MicroVMのWebSocketとS3の署名付きURLはCloudFrontを通らないので、WAFの対象外です(トークンと署名で守ります)。

### カスタムドメイン

作成済みのパブリックホストゾーンとサブドメインを指定すると、ACMの証明書(us-east-1)、CloudFrontの代替ドメイン、Route53のAレコードを作ります。指定しなければCloudFrontのドメインを使います。

```hcl
# terraform.tfvars
hosted_zone_name = "example.com"
subdomain        = "splat" # splat.example.comになる
```

## 使い方

### ユーザーを作る

ログインするユーザーは管理者が作ります(セルフサインアップは無効)。リポジトリの直下で実行します。

```bash
make user EMAIL=you@example.com
```

ユーザープールIDはTerraformの出力(`user_pool_id`)から読みます。最後に、ログインするURLが表示されます。
仮パスワードはCognitoからメールで届きます(差出人は`no-reply@verificationemail.com`)。Cognito標準のメール送信は1日50通までです。

### ログインする

表示されたURLを開くと、Cognitoのログイン画面に移ります。メールアドレスと仮パスワードでログインし、新しいパスワードを決めます。パスワードは12文字以上で、英大文字、英小文字、数字を含めます。

### シーンを作る

1. 一覧の画面で動画をドロップするか選び、名前を確かめて「アップロード」を押す。動画は5〜180秒、500MB以下。カメラを固定して物体を回した動画(ろくろ撮影)は「背景を消して物体だけにする」を選ぶ
2. シーンの画面で、処理の段階が5秒ごとに更新される(フレームの抽出 → カメラ位置の推定 → 3Dシーンの生成 → 表示用の変換)。1件30分ほどかかる(3Dシーンの生成が約23分)。ほかのシーンの生成中は、その生成が終わるまで順番を待つ
3. 完了すると、シーンが表示される。ドラッグで回転、右ドラッグで移動、ホイールで拡大・縮小する。表示した最初の視点が、一覧のサムネイルになる(それまでは動画のフレーム)
4. 「ダウンロード」から、表示中のシーン(.sog)と、切り抜く前の元データ(.ply)を保存できる。.plyはSuperSplatなどほかのツールで使える

撮り方は2通りに対応しています。カメラ位置の推定の後で、カメラが中心を向いているか外を向いているかから自動で判定します。

| 撮り方 | 撮り方のコツ | ビューアの最初の視点と操作 |
| --- | --- | --- |
| 物体中心(被写体の周りを回る) | 1mほどの距離で、被写体と同じ高さから1周し、止めずに斜め上から見下ろしてもう1周する | 外側から被写体を見る。ドラッグで回転、右ドラッグで移動、ホイールで拡大・縮小 |
| 自分中心(その場で回って周りを撮る) | スマホを持った腕を伸ばし、体ごとゆっくり1周する。その場で回転するだけだと奥行きが求められない | 撮影した位置から最初のフレームの方向を見る。ドラッグで見回す、右ドラッグで前後左右に移動 |

どちらも、ズームやレンズの切り替え(iPhoneのマクロ制御)をしないこと、露出とピントを固定することが大事です。

物体中心のシーンは、最初のフレームを撮った位置から、全カメラの視線が集まる点を見て始まります(2026/12/08より前のシーンは、全ガウシアンの範囲から決めるので、遠くに散ったガウシアンがあると何もない所から見て真っ暗になる。「視点を戻す」も同じ)。

**背景を消して物体だけにする(ろくろ撮影)**：カメラを固定して物体を回すと、止まっている背景と回る物体が食い違い、カメラ位置の推定が崩れます。この項目を選ぶと、フレームごとに物体の領域をU²-Net(rembgが配布するONNX、Apache-2.0)で求め、ほかを黒にしてから処理します。カメラが物体の周りを回ったのと同じになり、物体中心のシーンとして表示されます。物体の領域(マスク)は学習にも渡し、学習では背景の色を毎回ランダムに変えて、背景にガウシアンが残らないようにします。歩いて撮った動画で、周りを消して物体だけにしたいときにも使えます。

- 物体を画面の中央に大きく、背景はなるべく無地にする。いちばん大きく目立つものを物体とみなすので、回転台や手が一緒に残ることがある
- ライトはカメラ側に固定されるので、回すと陰影が変わる。光は全体から均一に当てる
- 底面は撮れない

### 切り抜きを編集する

1. 「切り抜きを編集」を押すと、シーンのMicroVMが起動する(起動済みなら、それにつなぐ)
2. 最小と最大の座標(X、Y、Z)を入れると、切り抜く範囲が黄色の箱で表示される
3. 「切り抜く」で範囲を確定する。「自分の操作を元に戻す」で自分の直前の切り抜きを取り消す(ほかの人の切り抜きは消えない)
4. 「保存」を押してから「編集を終える」を押すと、切り抜いたシーン(`edited.sog`)が表示とダウンロードに反映される

共有した相手と同時に編集できます。参加中の人と、だれの切り抜きかが編集の欄に出て、操作は全員に反映されます。

### 共有する

1. シーンの画面の「共有」に相手のメールアドレスを入れて「共有」を押す。相手は先に`make user`で作っておく
2. 相手の一覧に、そのシーンが所有者のメールアドレス付きで出る。相手はシーンを見る、ダウンロードする、切り抜きを一緒に編集する、ことができる
3. 名前の変更、削除、共有の管理は所有者だけができる。共有した相手は「共有から外れる」で自分を外せる。所有者は「外す」で相手を外せる

### 名前の変更と削除

シーンの画面の「名前を変更」で名前を、「シーンを削除」で動画、3Dシーン、切り抜いた結果をまとめて削除できます。削除は元に戻せません。

使い終わったあとに止める操作はいりません。GPUは学習の約15分後に0台に戻り、MicroVMは15分操作がないと一時停止します。

## 依存のロック

PythonとNode.jsの依存はロックしています。公開から7日以上経った版だけを使います。

```bash
make lock
```

学習のイメージのtorchとCUDAの依存(`apps/train/requirements-torch.txt`)は、Lambda Managed InstancesのGPUを検証したときのロックをそのまま使っています。

## 割り切り

- 課金、組織・テナントの管理、メール通知はない
- 共有はメールアドレスで指定した登録済みのユーザーだけ(招待やリンクでの共有はない)。権限は1種類(見る、ダウンロード、編集)で、閲覧だけの共有や所有者の譲渡はない
- 共有を外しても、その人が接続中の編集は、ウィンドウを閉じるまで続けられる(MicroVMのトークンを個別に取り消せないため)
- WAFのログは取らない(CloudWatchのメトリクスとサンプルのリクエストだけ)
- 一覧のサムネイル(ビューアの最初の視点)は、シーンを初めてブラウザで開いたときに作る。開くまでは動画のフレームを出す
- 学習は1件ずつ(GPUは1台)。同時に来たシーンは、Lambdaの非同期呼び出しのキューで順番を待つ(最大6時間)。順番は厳密な先着順ではない
- 学習が強制終了した(メモリ不足など)ときは、FAILEDになるまで最大7時間かかる
- 動画のトリミング、floaterの自動除去、回転した箱での切り抜きはない
- 暗号化はAWS管理のキーを使う(KMSのカスタマー管理キーは使わない)
- VPCフローログ、S3アクセスログは取らない
- CodeBuildはdocker buildのため特権モードで動かす
- Managed Instancesはパブリックサブネットに置き、パブリックIPを付ける(NATゲートウェイを置かない)。インバウンドはセキュリティグループで全て拒否し、アウトバウンドは443番を0.0.0.0/0へ許可する
- APIのMicroVMの操作の権限は、リソースを絞っていない(MicroVMのARNが起動時に決まるため)
- 球面調和(SH)は学習でも変換でも使わない。色は視点によらず一定になる(CPUでのSHの圧縮が30万点で15分を超えるため。学習だけSHを使うと、表示で色の粒になる)。2026/12/07より前のシーンの`scene.ply`にはSHが残る
- 学習は8枚に1枚を使わず、学習後にその画像とのPSNRを計算してログに出す(画面には出さない)。学習中は、画像ごとの明るさと色の補正、カメラ位置の微調整も学習する(出力には含めない)

## デプロイで確かめたこと(2026/12/06、ap-northeast-1)

30秒・100フレームの動画で確かめました。

- アップロードからREADYまで約9分(GPUが0台の状態から)。extractが18秒、SfMが251秒(100枚すべて登録、13,243点)、学習が7,000ステップで50秒(約30万点)、convertが12秒
- scale to zeroのManaged Instancesに非同期で呼ぶと、スロットリングされて再試行され、インスタンスが起動してから処理される。最後の呼び出しから約15分で実行環境が止まり、インスタンスが終了する
- 直前に終了したインスタンスの分がvCPUのクォータに残っていて、起動に一度失敗することがある(再試行で起動する)
- 学習の関数から`SendDurableExecutionCallback*`を呼べる(IAMのリソースは`orchestrator`の関数のARNでよい)
- Web Functionsのエンドポイントは、リビジョンより先に作れない。APIはCognitoのクライアントIDを`config.json`から読む
- Web Functionsのログは、まず`/aws/lambda/web/<名前>.local`に出る。実行ロールに`.local`への書き込みの権限が要る
- MicroVMのイメージのビルドでNode.js 24が入る。イメージの更新は約2分半
- MicroVMの中で、AWS SDKが実行ロールの認証情報でS3とDynamoDBを使える
- MicroVMの編集で、2つの接続、操作の共有、undo、保存(`edited.sog`)ができる
- APIからMicroVMを起動するには、実行ロールに受信と外向きのネットワークコネクターへの`lambda:PassNetworkConnector`が要る
- 学習は、本体から数千離れた位置にもGaussianを少し残す。ビューアは、各軸の両端1%を除いた範囲にカメラを合わせる
- 200枚の動画で、SfMが約3分、30,000ステップの学習が1,363秒(上限の100万点)。アップロードから完了まで約29分
- カメラの画像の下向きの平均を重力の向きとみなすと、53度傾いていたシーンが水平になった
- GPUの使用中に来た学習は、非同期呼び出しのキューで順番を待つ。16分以上待っても失敗しない(callbackの期限を延ばした後)
- NATゲートウェイなしで、パブリックサブネットのManaged Instances(パブリックIP)からLambdaのAPI(callback、ハートビート)とECRに届く。GPUの起動は約2分
- gsplat(mainの`512d366`)は、GCC 12とCUDA 12.8のビルド用イメージでtorch 2.14.1向けにビルドできる。ビルドは約1時間40分
- CodeBuildからDocker Hubの取得は、今回のデプロイでは回数制限にかからなかった
- 自分中心の動画は、焦点距離の初期値(動画のフレームにはEXIFがないので長辺の1.2倍)が実際(約0.5倍の広角)と離れていると、カメラが内向きに並ぶ裏返しのシーンになった。基礎行列から焦点距離を推定して初期値にすると、200枚すべて登録、約4.7万点で、自分中心と判定された
- 学習のイメージのビルド(約90分)を待つ間にAWSの認証が切れると、applyが止まる。ビルドは続いて成功する。CodeBuildはすでにあるタグをビルドしないので、再ログインしてapplyし直せば1分ほどで終わる

## 未確認のこと

- durable functionsのinvokeで呼んだ関数に、実行時間の上限があるか(学習だけcallbackで待つのはこのため)
- 開いたままのWebSocketがMicroVMのアイドル判定に影響するか、トークンの期限が切れたときに接続が切れるか
- 切り抜きのプレビューの箱の位置が、保存後の結果と一致するか(ブラウザでのログインから保存までの流れは確認済み)
- 100万点のシーンを、MicroVM(2GBから8GBまで伸びる)で保存できるか
