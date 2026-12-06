# syntax=docker/dockerfile:1
# Build with the repository root as context: the workspace needs every member's manifest.
FROM rust:1.94.1-bookworm AS build
ENV CARGO_NET_RETRY=10 CARGO_HTTP_TIMEOUT=120
WORKDIR /src
COPY . .
RUN --mount=type=cache,target=${CARGO_HOME}/registry \
    --mount=type=cache,target=${CARGO_HOME}/git \
    --mount=type=cache,target=/src/target,sharing=locked \
    cargo build --release --locked -p cdash-relay \
    && mkdir -p /out && cp target/release/cdash-relay /out/cdash-relay

# glibc as built; the CA certificates reqwest needs for the account service ship in it.
FROM gcr.io/distroless/cc-debian12:nonroot
COPY --from=build /out/cdash-relay /usr/local/bin/cdash-relay
EXPOSE 8080
ENTRYPOINT ["/usr/local/bin/cdash-relay"]
