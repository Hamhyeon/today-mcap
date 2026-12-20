name: Daily Market Cap Snapshot Update

on:
  schedule:
    # 매일 UTC 23:30 = 한국시간(KST) 오전 08:30 자동 실행 (미국장 마감 반영)
    - cron: '30 23 * * *'
  # GitHub Actions 탭에서 'Run workflow' 버튼으로 언제든 수동 실행 가능
  workflow_dispatch:

permissions:
  contents: write

jobs:
  update-snapshot:
    runs-on: ubuntu-latest

    steps:
      - name: 저장소 체크아웃
        uses: actions/checkout@v4

      - name: Node.js 20 설정
        uses: actions/setup-node@v4
        with:
          node-version: '20'

      - name: 한국·전세계 TOP 100 및 지수 스냅샷 갱신
        run: node scripts/update-snapshot.mjs

      - name: 변경된 snapshot.json 자동 커밋 및 푸시
        run: |
          git config user.name "github-actions[bot]"
          git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
          if [ -n "$(git status --porcelain snapshot.json)" ]; then
            git add snapshot.json
            git commit -m "chore: update daily market cap snapshot ($(TZ=Asia/Seoul date +'%Y-%m-%d'))"
            git push
          else
            echo "변경사항 없음"
          fi