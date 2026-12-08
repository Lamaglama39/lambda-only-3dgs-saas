# 開発

## テスト

```bash
make install
make test
```

| 対象 | 確かめること |
| --- | --- |
| `apps/pipeline` | 合成した画像と動画で、OpenCVとpycolmapを実際に動かす(SfMまで20秒ほど) |
| `apps/train` | GPUを使わない部分(SSIM、PLYの書き出し、データの読み込み)と、gsplatを偽物に差し替えた学習ループ。gsplat本体はGPUがないと動かないので、学習の結果はデプロイ後に確かめる |
| `apps/convert` | 実際のsplat-transformで.plyを.sogに変換し、箱での切り抜きを確かめる |
| `apps/session` | ローカルのポートでサーバーを立て、参加、操作の共有、取り消し、保存を確かめる。Claude Codeのサンドボックスでは`sandbox.network.allowLocalBinding: true`が必要 |
| `apps/api` | AWSのSDKを偽物に差し替え、認証、所有者と共有の権限、編集の参加の証明を確かめる |
| `apps/web` | ログインのPKCE、切り抜きの箱の変換、状態の表示 |

## 整形

```bash
make fmt
```

Pythonはruff、Node.jsとTypeScriptはPrettier、Terraformは`terraform fmt`で整形します。

## 依存のロック

PythonとNode.jsの依存はロックしています。公開直後の版を避けるため、公開から7日以上経った版だけを使います(uvはリポジトリの直下の`uv.toml`の`exclude-newer`、npmは`package.json`がある各フォルダの`.npmrc`の`min-release-age`)。

Pythonのロック(`requirements-*.txt`)は次のコマンドで作り直します。Node.jsのロックは各フォルダの`package-lock.json`です。

```bash
make lock
```

学習のイメージのtorchとCUDAの依存(`apps/train/requirements-torch.txt`)は、Lambda Managed InstancesのGPUを検証したときのロックをそのまま使っています。
