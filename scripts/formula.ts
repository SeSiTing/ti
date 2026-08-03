/**
 * 生成 Homebrew formula。
 *
 *   npm run formula            # 用 npm 上的最新版本
 *   npm run formula -- 0.1.0   # 指定版本
 *
 * 输出贴进 SeSiTing/homebrew-tap 的 Formula/ti.rb 即可。
 *
 * 为什么不像 siti 那样让 CI 自动写：siti 是 Go，goreleaser 顺手就把 formula
 * 提交回 tap 了。ti 是 npm 包，没有等价工具，而发版频率低到不值得养一条 CI ——
 * 手动贴一次比维护 workflow 便宜。真发烦了再把这个脚本挂到 Actions 上，
 * 它的输出已经是最终产物，挂上去只差一个 git commit。
 *
 * sha256 必须现算：npm registry 的 metadata 只给 sha1（dist.shasum）和
 * sha512（dist.integrity），homebrew 要的 sha256 hex 两个都不是。
 */
import { createHash } from "node:crypto";

const PKG = "@sesiting/ti";
const HOMEPAGE = "https://github.com/SeSiTing/ti-agent";

interface Registry {
  "dist-tags": { latest: string };
  versions: Record<string, { dist: { tarball: string } }>;
}

function formula(version: string, url: string, sha256: string): string {
  return `# 由 \`npm run formula\` 生成，不要手改。
class Ti < Formula
  desc "极简 coding agent —— 一个 loop、三个工具、零运行时依赖"
  homepage "${HOMEPAGE}"
  url "${url}"
  sha256 "${sha256}"
  license "MIT"

  depends_on "node"

  def install
    system "npm", "install", *std_npm_args
    bin.install_symlink Dir["#{libexec}/bin/*"]
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/ti --version")
    assert_match "ti · ", shell_output("#{bin}/ti --help")
  end
end`;
}

async function main(): Promise<void> {
  const res = await fetch(
    `https://registry.npmjs.org/${encodeURIComponent(PKG)}`,
  );
  if (!res.ok) {
    console.error(
      res.status === 404
        ? `${PKG} 还没发布到 npm。先 \`npm publish --access public\`，再跑这个。`
        : `registry 返回 ${res.status}`,
    );
    process.exit(1);
  }

  const meta = (await res.json()) as Registry;
  const version = process.argv[2] ?? meta["dist-tags"].latest;
  const entry = meta.versions[version];
  if (!entry) {
    console.error(
      `没有版本 ${version}。已发布：${Object.keys(meta.versions).join(", ")}`,
    );
    process.exit(1);
  }

  const url = entry.dist.tarball;
  const bytes = new Uint8Array(await (await fetch(url)).arrayBuffer());
  const sha256 = createHash("sha256").update(bytes).digest("hex");

  console.log(formula(version, url, sha256));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
