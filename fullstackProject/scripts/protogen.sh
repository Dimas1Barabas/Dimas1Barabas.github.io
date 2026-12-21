#!/usr/bin/env bash
# Кодоген gRPC-контрактов: proto/*.proto -> services/*/internal/pb/*.pb.go
# (какой контракт в какой сервис — разводит include в proto/buf.gen.yaml)
#
# Инструменты (buf + плагины protoc-gen-go*) ставятся через `go install`
# в GOPATH/bin при отсутствии — protoc-бинарь не нужен вовсе.
# Сгенерированный код КОММИТИМ: это исходники, CI кодоген не запускает.
#
# Запуск из корня fullstackProject: scripts/protogen.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
gopath="$(go env GOPATH)"
gobin="${gopath//\\//}/bin"
export PATH="$gobin:$PATH"

command -v protoc-gen-go >/dev/null || go install google.golang.org/protobuf/cmd/protoc-gen-go@latest
command -v protoc-gen-go-grpc >/dev/null || go install google.golang.org/grpc/cmd/protoc-gen-go-grpc@latest
command -v buf >/dev/null || go install github.com/bufbuild/buf/cmd/buf@latest

cd "$root/proto"
buf generate --template buf.gen.yaml --path recommendation.proto
buf generate --template buf.gen.reminder.yaml --path reminder.proto
buf generate --template buf.gen.pricing.yaml --path pricing.proto
buf generate --template buf.gen.ratelimiter.yaml --path ratelimiter.proto
buf generate --template buf.gen.flags.yaml --path flags.proto
buf generate --template buf.gen.outbox.yaml --path outbox.proto
buf generate --template buf.gen.detective.yaml --path detective.proto
echo "OK: proto -> services/*/internal/pb/"

# копии контрактов для NestJS-стороны: proto-loader читает .proto в рантайме;
# пара «файл:модуль» — какой контракт в какую папку API положить
# (детективовский detective.proto живёт в модуле fraud)
for copy in \
  recommendation.proto:recommendations \
  reminder.proto:reminders \
  pricing.proto:pricing \
  ratelimiter.proto:ratelimiter \
  flags.proto:flags \
  outbox.proto:outbox \
  detective.proto:fraud; do
  file="${copy%%:*}"
  dir="${copy##*:}"
  mkdir -p "$root/apps/api/src/$dir/proto"
  cp "$root/proto/$file" "$root/apps/api/src/$dir/proto/$file"
done
echo "OK: proto -> apps/api/src/{recommendations,reminders,pricing,ratelimiter,flags,outbox,fraud}/proto/"
