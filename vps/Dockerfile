FROM rust:1-slim-bookworm AS build
RUN apt-get update && apt-get install -y --no-install-recommends musl-tools && rm -rf /var/lib/apt/lists/* \
 && rustup target add x86_64-unknown-linux-musl && rustup component add clippy
WORKDIR /src
COPY Cargo.toml Cargo.lock* ./
COPY common common
COPY agent agent
COPY ctl ctl
COPY broker broker
COPY docker/browser/policy.json docker/browser/policy.json
ENV CARGO_TARGET_DIR=/target CARGO_BUILD_JOBS=3
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/target \
    cargo build --release --locked --target x86_64-unknown-linux-musl \
 && mkdir -p /out && cp /target/x86_64-unknown-linux-musl/release/fsb-broker /target/x86_64-unknown-linux-musl/release/fsb-agent /target/x86_64-unknown-linux-musl/release/fsb-ctl /out/

FROM build AS check
RUN --mount=type=cache,target=/usr/local/cargo/registry --mount=type=cache,target=/target \
    cargo clippy --locked --all-targets --target x86_64-unknown-linux-musl -- -D warnings \
 && (cargo test --locked --target x86_64-unknown-linux-musl > /out/test.log 2>&1 || (cat /out/test.log; exit 1)) && cat /out/test.log

FROM scratch AS ctl
COPY --from=build /out/fsb-ctl /fsb-ctl

FROM scratch AS broker
COPY --from=build /out/fsb-broker /fsb-broker
USER 64100:64100
ENTRYPOINT ["/fsb-broker"]

FROM debian:stable-slim AS guest
ENV DEBIAN_FRONTEND=noninteractive
RUN apt-get update && apt-get install -y --no-install-recommends ca-certificates curl gnupg tigervnc-standalone-server tigervnc-tools openbox wmctrl procps tini busybox-static fonts-liberation fonts-noto-color-emoji \
 && install -d -m 0755 /etc/apt/keyrings \
 && curl -fsSL https://dl.google.com/linux/linux_signing_key.pub | gpg --dearmor -o /etc/apt/keyrings/google-chrome.gpg \
 && echo "deb [arch=amd64 signed-by=/etc/apt/keyrings/google-chrome.gpg] https://dl.google.com/linux/chrome/deb/ stable main" > /etc/apt/sources.list.d/google-chrome.list \
 && apt-get update && apt-get install -y --no-install-recommends google-chrome-stable \
 && apt-get purge -y curl gnupg && apt-get autoremove -y && rm -rf /var/lib/apt/lists/* /etc/apt/sources.list.d/google-chrome.list \
 && chmod 0755 /opt/google/chrome/chrome-sandbox \
 && groupadd -g 64101 browser && useradd -m -u 64101 -g 64101 -s /usr/sbin/nologin browser \
 && install -d -m 0700 -o 64101 -g 64101 /profile
ENV LANG=C.UTF-8 TZ=Europe/Berlin
COPY docker/browser/rc.xml /etc/fsb/rc.xml
COPY docker/browser/policy.json /etc/opt/chrome/policies/managed/fsb.json
COPY docker/browser/entrypoint.sh /usr/local/bin/entrypoint.sh
COPY docker/browser/verify-inside.sh /usr/local/bin/fsb-verify-inside
COPY --from=build /out/fsb-agent /usr/local/bin/fsb-agent
COPY docker/browser/init /sbin/fsb-init

FROM debian:stable-slim AS probe
COPY docker/browser/verify-inside.sh /usr/local/bin/fsb-verify-inside
ENTRYPOINT ["/usr/local/bin/fsb-verify-inside"]
