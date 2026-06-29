{
  description = "agent-sandbox — run Claude Code inside a local gondolin microVM";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { self, nixpkgs }:
    let
      # gondolin's QEMU backend is Linux/KVM-oriented; scope to the systems
      # we actually support rather than pretending to be cross-platform.
      systems = [
        "x86_64-linux"
        "aarch64-linux"
      ];
      forAllSystems = nixpkgs.lib.genAttrs systems;
      pkgsFor = system: nixpkgs.legacyPackages.${system};
    in
    {
      devShells = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.mkShell {
            # node runs the CLI/tests; qemu is the VM backend; lz4 + cpio +
            # e2fsprogs are gondolin's image-build tools; cacert provides a CA
            # bundle. docker (for building the Debian guest image) must come
            # from the host — it talks to the host daemon.
            packages = [
              pkgs.nodejs_24
              pkgs.qemu
              pkgs.lz4
              pkgs.cpio
              pkgs.e2fsprogs
              pkgs.cacert
            ];

            shellHook = ''
              echo "agent-sandbox dev shell"
              echo "  qemu: $(command -v qemu-system-x86_64 || echo MISSING)"
              echo "  node: $(node --version)"
              echo "Run: npm install && npm test"
              echo "Then: node --experimental-strip-types src/cli.ts --help"
            '';
          };
        }
      );

      packages = forAllSystems (
        system:
        let
          pkgs = pkgsFor system;
        in
        {
          default = pkgs.buildNpmPackage {
            pname = "agent-sandbox";
            version = "0.1.0";
            src = ./.;

            # Update with `nix run nixpkgs#prefetch-npm-deps -- package-lock.json`
            # whenever package-lock.json changes.
            npmDepsHash = "sha256-AGq+ADpo+fGdiSmqFrPmJ6qdI9TYQV8d5gmRlRrK/sg=";

            # engines require Node >= 24; the build is `npm run build` (tsc).
            nodejs = pkgs.nodejs_24;

            nativeBuildInputs = [ pkgs.makeWrapper ];

            # Bake the tools agent-sandbox invokes by name onto PATH (NixOS
            # has none of these globally): qemu (VM backend) plus lz4/cpio/
            # e2fsprogs (image build). docker is intentionally NOT bundled —
            # it must be the host's client/daemon — so it's taken from the
            # caller's PATH at runtime.
            postInstall = ''
              wrapProgram $out/bin/agent-sandbox \
                --prefix PATH : ${pkgs.lib.makeBinPath [ pkgs.qemu pkgs.lz4 pkgs.cpio pkgs.e2fsprogs ]} \
                --set-default SSL_CERT_FILE ${pkgs.cacert}/etc/ssl/certs/ca-bundle.crt
            '';

            meta = {
              description = "Run Claude Code inside a local gondolin microVM";
              mainProgram = "agent-sandbox";
            };
          };
        }
      );

      apps = forAllSystems (system: {
        default = {
          type = "app";
          program = "${self.packages.${system}.default}/bin/agent-sandbox";
        };
      });
    };
}
