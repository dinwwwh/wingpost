# The Wingpost image: the --aot binary on distroless (glibc only, no shell, runs as non-root).
# Build the binary first (bun run build:aot), then: docker build -t wingpost .
# An empty /data owned by the non-root user, so a new volume is writable. It runs on the build
# machine, so an arm64 image builds on x64 without emulation.
FROM --platform=$BUILDPLATFORM gcr.io/distroless/base-nossl-debian12:debug@sha256:51c3587676d971b6744b1ac93bc7f64c6604e14b70ed87d1f353a6c060407e8a AS data
RUN ["/busybox/mkdir", "/data"]

FROM gcr.io/distroless/base-nossl-debian12:nonroot@sha256:be40c00dfabd86576d92666e87e406714d5618342de1a0c213ad232de255172e
COPY --from=data --chown=nonroot:nonroot /data /data
COPY --chmod=755 dist/wingpost /usr/local/bin/wingpost
# The default data folder is ./data, so commands run here use /data.
WORKDIR /
VOLUME /data
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s --start-interval=2s CMD ["wingpost", "health"]
ENTRYPOINT ["wingpost"]
CMD ["serve"]
