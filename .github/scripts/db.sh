#!/usr/bin/env bash
# Usage: db.sh start|wait <store>. start runs $SELFGRAPH_TEST_DATABASES servers, one per test worker, on consecutive
# ports from the default the tests use; wait blocks until they all answer.
# HydraDB serves Bolt from $HYDRADB_PORT: 17687 in the Python tests, 17688 in the TypeScript ones.
set -euo pipefail

action=$1
store=$2
databases=${SELFGRAPH_TEST_DATABASES:-1}
hydradb_image=ghcr.io/hydra-db/hydradb:0.6.0@sha256:dad3ed19f3dd4ceb8d2e304a6e2bcc23259faef107aabbfd04c0d93b9caf5ae7
hydradb_token=local-dev-auth-token-32-characters-long

pull() {
  for wait in 5 15 30 0; do
    docker pull -q "$1" && return
    sleep "$wait"
  done
  return 1
}

start_hydradb() {
  local name=$1 port=$2
  local dir="${RUNNER_TEMP:-/tmp}/$name"
  mkdir -p "$dir/data"
  printf '%s\n' "$hydradb_token" > "$dir/auth-token"
  chmod 600 "$dir/auth-token"
  sudo chown -R 10001:10001 "$dir"
  docker run -d --name "$name" -p "127.0.0.1:$port:7687" -p 127.0.0.1::9090 \
    -v "$dir/data:/data" -v "$dir/auth-token:/run/secrets/auth-token:ro" \
    -e CLOUD_PROVIDER=local -e LOCAL_PATH=/data -e GRAPH_NAMESPACE=default -e GRAPH_ID=default \
    -e GRAPH_CELL_ID=cell-0 -e GRAPH_CELLS=cell-0 -e GRAPH_NODE_ID=node-0 \
    -e GRAPH_ADVERTISED_BOLT_ADDR="127.0.0.1:$port" -e GRAPH_BOLT_NODE_ADDRESSES="node-0=127.0.0.1:$port" \
    -e GRAPH_AUTH_TOKEN_FILE=/run/secrets/auth-token -e GRAPH_ALLOW_PLAINTEXT=true "$hydradb_image"
}

start() {
  local name=sg-db-$1
  case $store in
    neo4j)
      docker run -d --name "$name" -e NEO4J_AUTH=neo4j/testpassword123 -e NEO4J_server_memory_heap_max__size=1G \
        -e NEO4J_server_memory_pagecache_size=256M -p "$((7687 + $1)):7687" neo4j:5.26
      ;;
    memgraph) docker run -d --name "$name" -p "$((7688 + $1)):7687" memgraph/memgraph:latest ;;
    falkordb) docker run -d --name "$name" -p "$((6380 + $1)):6379" falkordb/falkordb:latest ;;
    hydradb) start_hydradb "$name" "$((HYDRADB_PORT + $1))" ;;
  esac
}

ready() {
  local name=sg-db-$1
  case $store in
    neo4j) docker exec "$name" cypher-shell -u neo4j -p testpassword123 'RETURN 1' >/dev/null 2>&1 ;;
    memgraph) (echo >"/dev/tcp/127.0.0.1/$((7688 + $1))") 2>/dev/null ;;
    falkordb) grep -q PONG <<<"$(docker exec "$name" redis-cli ping 2>/dev/null)" ;;
    hydradb) curl -fsS "http://$(docker port "$name" 9090/tcp 2>/dev/null | head -n 1)/readyz" >/dev/null 2>&1 ;;
    *) true ;;
  esac
}

case $action in
  start)
    case $store in
      neo4j) pull neo4j:5.26 ;;
      memgraph) pull memgraph/memgraph:latest ;;
      falkordb) pull falkordb/falkordb:latest ;;
      hydradb) pull "$hydradb_image" ;;
    esac
    for ((i = 0; i < databases; i++)); do start "$i"; done
    ;;
  wait)
    for ((i = 0; i < databases; i++)); do
      for ((tries = 0; ; tries++)); do
        ready "$i" && break
        if ((tries == 240)); then
          cat "${RUNNER_TEMP:-/tmp}/db.log" || true
          docker logs "sg-db-$i" || true
          exit 1
        fi
        sleep 1
      done
    done
    ;;
  *)
    echo "usage: db.sh start|wait <store>" >&2
    exit 2
    ;;
esac
