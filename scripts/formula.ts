/**
 * 为 GitHub Release 资产生成 Homebrew Formula。
 *
 *   npm run formula -- 0.1.0 /path/to/ti_0.1.0.tar.gz
 *
 * 版本号变更推送到 main 后，publish workflow 会打包 Release 资产、
 * 调用本脚本，并自动提交 SeSiTing/homebrew-tap 的 Formula/ti.rb。
 * 本地运行仍可用于预览最终 Formula。
 */
import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";

const HOMEPAGE = "https://github.com/SeSiTing/ti-agent";

function formula(version: string, sha256: string): string {
  const url = `${HOMEPAGE}/releases/download/v${version}/ti_${version}.tar.gz`;
  return `# 由 \`npm run formula\` 生成，不要手改。
class Ti < Formula
  desc "极简 coding agent —— 一个 loop、三个工具、零运行时 npm 依赖"
  homepage "${HOMEPAGE}"
  url "${url}"
  sha256 "${sha256}"
  license "MIT"

  depends_on "node"

  def install
    libexec.install "package.json", "dist"
    bin.install_symlink libexec/"dist/index.js" => "ti"
  end

  test do
    assert_match version.to_s, shell_output("#{bin}/ti --version")
    assert_match "ti · ", shell_output("#{bin}/ti --help")
  end
end`;
}

async function main(): Promise<void> {
  const version = process.argv[2];
  const archive = process.argv[3];
  if (!version || !/^\d+\.\d+\.\d+$/.test(version) || !archive) {
    console.error("usage: npm run formula -- <version> <release-archive>");
    process.exit(1);
  }

  const bytes = await readFile(archive);
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  console.log(formula(version, sha256));
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
