FROM rust:1.94.1-slim-trixie@sha256:2752b332db73fdbb7dc576f06c82ed1f312005784ef913d7e04a28f5f55dc581 AS build
WORKDIR /build
COPY Cargo.toml Cargo.lock ./
COPY src/ src/
RUN cargo build --locked --release

FROM gcr.io/distroless/cc-debian13:nonroot@sha256:b7e81cb1af38d9345680e68bcf564d388f96304e25222030fc8c051faf8565b3
COPY --from=build /build/target/release/kordox-relay /usr/local/bin/kordox-relay
USER 65532:65532
EXPOSE 8787
ENTRYPOINT ["/usr/local/bin/kordox-relay"]
CMD ["--listen", "0.0.0.0:8787"]
HEALTHCHECK --interval=5s --timeout=3s --start-period=2s --retries=3 CMD ["/usr/local/bin/kordox-relay", "--probe", "127.0.0.1:8787"]
