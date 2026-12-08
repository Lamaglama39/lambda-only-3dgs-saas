# 土台(base.Dockerfile)に学習のコードを足す。土台はCodeBuildがタグを決めて渡す。
ARG TRAIN_BASE
FROM ${TRAIN_BASE}

COPY src/*.py ${LAMBDA_TASK_ROOT}/
CMD ["handler.handler"]
