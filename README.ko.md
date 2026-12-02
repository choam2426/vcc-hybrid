# vcc-hybrid

[English](README.md)

에이전트의 대화 압축에 쓰는 방법입니다. 규칙으로 추린 요약에, 모델이 쓰는 **상태 기록**을 더합니다. 이 저장소에는 방법의 벤치 결과와, 이 방법을 써 볼 수 있는 [Pi](https://github.com/earendil-works/pi) 확장이 들어 있습니다.

## 왜 필요한가

대화가 길어져 컨텍스트 창이 차면, 에이전트는 오래된 대화를 줄여 자리를 만듭니다. 이것을 **압축**이라고 합니다. Claude Code, Codex, Pi는 기본적으로 **모델이 요약을 씁니다.** 읽기 좋지만, 요약에서 빠진 세부는 되찾기 어렵습니다.

[VCC](https://github.com/lllyasviel/VCC)는 대화 기록을 규칙으로 정리하고 원문을 다시 찾을 수 있게 합니다. 이 방식을 응용한 [`pi-vcc`](https://github.com/sting8k/pi-vcc)는 모델을 부르지 않고 요약을 만듭니다. 다만 요약에 답이 없으면, 에이전트가 먼저 원문을 확인할 필요를 알아차려야 합니다. [CompactBench Practice](results/compactbench-practice/README.md#what-the-sessions-showed)에서 기본 설정의 `pi-vcc`는 답이 원문에 있는데도 2,575번이나 “언급되지 않았다”고 답했습니다. 그중 2,234건은 원문을 한 번도 조회하지 않은 질문 묶음에서 나왔습니다.

검색을 하더라도 **어떤 메시지를 찾아내느냐**가 답을 좌우합니다. 배포일을 물었을 때 금요일로 정한 메시지만 찾고 월요일로 미룬 메시지를 놓치면, 원문을 보고도 예전 날짜를 답할 수 있습니다. 그래서 `vcc-hybrid`는 현재 결정을 요약 옆에 따로 적고 근거가 된 메시지 번호를 붙입니다. 배포일을 알기 위해 매번 검색할 필요가 없고, 결정의 근거가 필요하면 해당 메시지를 바로 조회할 수 있습니다.

## 상태 기록

`vcc-hybrid`는 규칙 요약을 그대로 두고 그 옆에 상태 기록을 하나 더 둡니다. 상태 기록은 대화에서 다룬 주제마다 한 줄씩, **지금 상태**와 그 근거가 된 **원문 메시지 번호**를 적은 목록입니다. 압축할 때마다 모델이 이전 기록과 새로 압축되는 대화를 읽고 기록 전체를 다시 씁니다.

예를 들어 처음에 금요일 배포로 정했다가, 412번 메시지에서 월요일로 미뤘다고 합시다. 상태 기록에는 이렇게 남습니다.

```
배포 일정 — 월요일로 연기, 금요일 계획은 취소 (#412)
```

압축한 뒤에 "배포 언제였지?"라고 물으면, 모델은 이 줄을 보고 바로 답합니다. 당시 뭐라고 했는지까지 알아야 한다면 412번 메시지를 조회합니다.

| | 모델 요약<br>(Claude Code, Codex, Pi 기본) | 규칙 요약<br>(`pi-vcc`) | 규칙 요약 + 상태 기록<br>(`vcc-hybrid`) |
|---|---|---|---|
| 요약을 만드는 방법 | 모델이 쓴다 | 규칙으로 추린다 | 요약은 규칙으로 추리고, 상태 기록은 모델이 쓴다 |
| 압축할 때 모델 호출 | 있음 | 없음 | 상태 기록을 쓸 때 있음 |
| 지금 유효한 것 | 요약을 쓰는 모델이 판단한다 | 따로 표시하지 않는다 | 주제마다 한 줄로 적는다 |
| 압축된 원문 | 요약이 대신한다 | 검색해 꺼낸다 | 번호로 조회하거나 내용으로 검색한다 |

## 동작 방식

![배포일을 월요일로 미룬 결정은 상태 기록에 남고, 당시 발언은 412번 메시지에서 조회할 수 있습니다.](docs/charts/how-it-works-ko-dark.svg)

1. 오래된 대화를 규칙으로 요약합니다. 모델을 부르지 않습니다. 최근 대화는 압축하지 않고 남깁니다.
2. 모델이 이전 상태 기록과 이번에 압축되는 원문을 읽고 32,000자(약 8K 토큰) 안에서 다시 씁니다. Git 개발판은 최근 대화를 참고해 무엇을 먼저 남길지 정하고, 작업을 이어 가는 데 필요한 정보를 원문 근거와 함께 남깁니다.
3. 답할 때 모델은 규칙 요약, 상태 기록, 최근 대화를 함께 봅니다. 답에 필요한 정보가 빠졌다면 원문을 확인합니다. 메시지 번호를 알면 그 번호로 조회하고, 모르면 내용으로 검색합니다.

자세한 내용은 [방법 문서](docs/method.md)에 있습니다.

## 결과

모든 측정은 Pi에서 v0.1.0의 상태 기록 프롬프트로 했습니다. 최근 대화를 우선순위 판단에 쓰는 Git 개발판의 성능은 이 수치에 반영되지 않습니다. 비교 대상은 Pi 기본 요약과 `pi-vcc`이고, Claude Code나 Codex의 압축과는 비교하지 않았습니다. 세 벤치는 서로 다른 능력을 측정하므로 점수를 합산하지 않습니다. [측정 기준](docs/evaluation.md)

### CompactBench Practice

대화 48개를 회차마다 압축하고 앞선 내용을 묻는 평가를 조건별로 3번 반복했습니다(DeepSeek V4.1 Flash `low`). 첫 압축 시점에 대화가 약 26~29K 토큰이라 기본 설정에서는 대부분이 압축되지 않습니다.

![Pi, pi-vcc, vcc-hybrid의 평균 점수, 원문 조회 횟수, 추정 비용. 기본 설정과 전부 압축 조건.](docs/charts/practice-ko-dark.svg)

| 압축 설정 | 비교군 | 1회 점수 | 2회 점수 | 3회 점수 | 평균 /100 | 원문 조회 횟수 | 압축 비용 | 답변 비용 |
|---|---|---:|---:|---:|---:|---:|---:|---:|
| 기본 | Pi | 87.36 | 86.58 | 86.69 | 86.88 | 0 | $1.39 | $3.75 |
| 기본 | `pi-vcc` | 72.01 | 72.11 | 74.03 | 72.72 | 2,819 | $0 | $14.54 |
| 기본 | `vcc-hybrid` | 93.75 | 93.94 | 93.86 | **93.85** | 953 | $2.17 | $8.83 |
| 전부 압축 | Pi 요약만 | 77.66 | 78.95 | 76.82 | 77.81 | 0 | $1.52 | $0.84 |
| 전부 압축 | `pi-vcc` | 90.64 | 90.20 | 91.02 | 90.62 | 36,041 | $0 | $33.28 |
| 전부 압축 | 상태 기록만 | 90.64 | 89.63 | 88.70 | 89.66 | 1,881 | ($1.84) | $1.95 |
| 전부 압축 | `vcc-hybrid` | 92.00 | 90.40 | 89.84 | 90.75 | 2,285 | $1.84 | $2.85 |

조회 횟수와 비용은 대화 48개를 모두 평가한 한 번의 실행을 기준으로 낸 3회 평균입니다. 비용은 비혼잡 시간대 단가로 추정했습니다. 괄호 안의 $1.84는 재사용한 상태 기록의 작성 비용으로, 이 조건에서 다시 들지는 않았습니다.

기본 설정에서는 `vcc-hybrid`가 가장 높은 점수를 받았습니다. 전부 압축하면 `pi-vcc`와 점수 차이는 0.13점이지만, `vcc-hybrid`의 원문 조회 횟수는 약 16분의 1, 압축과 답변을 합친 비용은 약 7분의 1이었습니다. [조건별 분석과 원자료](results/compactbench-practice/README.md)

### 코드 수리 재개

비교군별로 수정 중인 과제 22개를 각각 9번 재개했습니다(GPT-6.1 Terra `medium`). 각 지표는 과제당 6회씩 총 132회를 집계하되, 작업 응답 8회 시점과 최종 결과에 쓰인 실행 조합은 다릅니다. 압축은 재개 전에 한 번만 하므로 긴 작업에서 거듭 압축할 때의 성능은 측정하지 않습니다.

![전체 원문, Pi 요약, pi-vcc, vcc-hybrid의 작업 8회 안 통과율과 재개당 비용.](docs/charts/code-repair-ko-dark.svg)

| 비교군 | 작업 응답 8회 안에 통과 | 최종 통과 | 재개당 응답 수 | 재개당 원문 조회 | 재개당 추정 비용 |
|---|---:|---:|---:|---:|---:|
| 전체 원문(압축 없음) | 118/132 (89%) | 124/132 (94%) | 7.8 | 0 | $0.026 |
| Pi 요약 | 100/132 (76%) | 123/132 (93%) | 10.7 | 0 | $0.031 |
| `pi-vcc` | 104/132 (79%) | 121/132 (92%) | 11.3 | 1.2 | $0.027 |
| `vcc-hybrid` | 112/132 (85%) | 121/132 (92%) | 9.2 | 0.4 | $0.032 |

공식 조건인 작업 응답 8회 시점에서 `vcc-hybrid`는 85%를 통과했지만, Pi 요약 및 `pi-vcc`와 비교한 통과율 차이는 다중 비교 보정 후 유의하지 않았습니다. 응답 횟수를 제한하지 않았을 때는 압축한 세 비교군 중 `vcc-hybrid`가 가장 적은 응답으로 작업을 마쳤습니다. [과제별 결과와 통계 검정](results/code-repair-resume/README.md)

### BEAM 1M

비교군별로 약 100만 토큰 대화 35개를 한 번씩 실행했습니다(GPT-6.1 Terra `medium`). 각 대화에서 10번 압축한 뒤 20개 질문에 답하게 했습니다.

![BEAM 1M에서 Pi, pi-vcc, vcc-hybrid의 종합 점수, 원문 조회, 압축 비용과 시간, 질문당 답변 비용, 질문 유형별 점수.](docs/charts/beam-ko-dark.svg)

| 비교군 | 종합 점수 | 질문당 원문 조회 | 압축 후 첫 답변 요청의 입력 토큰 |
|---|---:|---:|---:|
| Pi 기본 | 0.436 | 0 | 25,245 |
| `pi-vcc` | 0.498 | 3.18 | 26,071 |
| `vcc-hybrid` | 0.540 | 1.24 | 33,750 |

| 비교군 | 압축 1회 추정 비용 | 압축 1회 시간 | 질문당 답변 추정 비용 | 질문당 답변 시간 |
|---|---:|---:|---:|---:|
| Pi 기본 | $0.125 | 72초 | $0.0100 | 5.8초 |
| `pi-vcc` | $0 | 0.08초 | $0.0143 | 14.3초 |
| `vcc-hybrid` | $0.150 | 118초 | $0.0169 | 9.8초 |

`vcc-hybrid`는 35개 대화 중 31개에서 Pi 기본보다 높은 점수를 받았습니다. `pi-vcc`보다는 22개에서 앞섰지만 부호 검정의 유의 기준에는 미치지 못했습니다. `pi-vcc`보다 압축은 오래 걸렸지만 질문당 원문 조회는 적었습니다. 평균 답변 시간도 14.3초보다 짧은 9.8초였습니다. [유형별 점수와 대화별 비교](results/beam-1m/README.md)

## Pi에서 써 보기

이 방법을 Pi 확장으로 제공합니다. `pi-vcc`를 쓰고 있다면 먼저 지웁니다. 둘 다 설치하면 세션을 시작할 때 경고가 뜹니다.

설치 경로는 하나를 고릅니다.

| 경로 | 설치되는 버전 | 명령 |
|---|---|---|
| npm | 최신 안정판 | `pi install npm:vcc-hybrid` |
| Git | `main`의 최신 개발판 | `pi install git:github.com/choam2426/vcc-hybrid@main` |
| Git | npm 없이 안정판 태그에 고정 | `pi install git:github.com/choam2426/vcc-hybrid@v0.1.1` |

경로를 바꿀 때는 먼저 기존 설치를 제거합니다.

- 자동 압축과 `/compact`는 요약과 상태 기록을 남깁니다. `/compact keep:N`은 최근 사용자 턴 N개를 압축하지 않고 남깁니다. 예를 들어 `/compact keep:2`는 두 턴을 남깁니다.
- `/compact 배포 제약을 중심으로`처럼 뒤에 글을 쓰면 상태 기록이 그 내용에 중점을 둡니다.
- `/vcc-hybrid state`로 현재 상태 기록을 봅니다. `/vcc-hybrid recall <검색어>`로 압축된 원문을 찾습니다. 모델은 `vcc_hybrid_recall` 도구를 씁니다.

상태 기록에는 현재 세션의 모델과 사고 수준을 씁니다. 바꾸려면 전역 또는 프로젝트 `settings.json`에 지정합니다.

```json
{
  "vccHybrid": {
    "model": "openai/gpt-6.1-terra",
    "thinking": "low"
  }
}
```

`main`에서는 지정한 모델로 상태 기록을 끝내지 못하면, 이번 압축의 남은 부분을 현재 세션의 모델과 사고 수준으로 이어서 처리합니다. 사용량 한도, 공급자·네트워크 오류, 시간 초과, 쓸 수 없는 응답, 문맥 한도가 여기에 해당합니다. 사용자가 취소했거나 설정이 잘못됐거나 두 모델이 같으면 전환하지 않습니다.

[최근 대화를 압축하지 않고 남기는 양](docs/method.md#recent-conversation-left-uncompacted)은 Pi의 `compaction.keepRecentTokens`에 비례합니다. 모델별 설정도 따릅니다. 상태 기록은 압축 중에 쓰므로 작성이 끝날 때까지 기다립니다. [압축 한 번에 일어나는 일](docs/method.md#one-compaction) · [실패 처리](docs/method.md#failure-handling-and-notifications) · [설계와 한계](docs/method.md#implementation-and-trade-offs)

## 로컬에서 확인하기

```sh
mise install
mise exec -- npm ci --ignore-scripts
mise exec -- npm run typecheck
mise exec -- npm test
mise exec -- npm run pi:vanilla -- --version
mise exec -- npm run pi:vcc -- --version
mise exec -- npm run bench:practice -- --dry-run
```

두 버전 확인 명령은 [잠금 파일](package-lock.json)의 Pi 1.6.0을 씁니다. `pi:vanilla`는 확장을 로드하지 않고 `pi:vcc`는 `@sting8k/pi-vcc` 0.12.0만 로드합니다. `vcc-hybrid`는 [벤치 어댑터](bench/hybrid-compaction.mjs)와 [Pi 실행기](bench/pi-baseline.mjs)에서 연결합니다. `--dry-run`은 모의 모델로 한 케이스의 압축·조회·채점 경로를 확인합니다. 첫 실행에는 데이터와 채점 의존성을 내려받지만 유료 모델을 호출하지 않습니다. 모의 점수는 성능 비교에 쓰지 않습니다. [검증 방법](docs/method.md#verification)에 단위 테스트, 세션 대조, 실제 모델 시험을 구분해 두었습니다.

## 라이선스

코드는 [MIT](LICENSE)입니다. [extension/vcc/](extension/vcc/)는 sting8k의 `pi-vcc`에서 가져온 코드로 [원본 MIT 고지](extension/vcc/LICENSE)를 유지합니다. CompactBench Practice 데이터는 Apache-2.0입니다. [BEAM 결과 데이터](results/beam-1m/README.md#data-and-license)는 CC BY-SA 4.0입니다. [코드 수리 결과](results/code-repair-resume/README.md#data-and-aggregation)에 사용한 Compact-Bench는 자체 기여분에 Apache-2.0을 적용하며 제3자 자료에는 원래 조건을 유지합니다.

## 감사와 참고 자료

- [VCC](https://github.com/lllyasviel/VCC)(View-oriented Conversation Compiler)는 `pi-vcc`가 바탕으로 삼은 규칙 기반 방식입니다. 논문: [View-oriented Conversation Compiler for Agent Trace Analysis](https://arxiv.org/abs/2603.29678).
- [pi-vcc](https://github.com/sting8k/pi-vcc)의 규칙 기반 요약과 조회 방식을 따릅니다. [Pi](https://github.com/earendil-works/pi)는 에이전트와 압축 API를 제공합니다.
- [CompactBench](https://github.com/compactbench/compactbench): [Practice 데이터](https://huggingface.co/datasets/compactbench/compactbench)와 [채점 방법](https://compactbench.com/methodology/).
- [Compact-Bench](https://github.com/cai-jianfeng/compact-bench): [코드 수리 재개 연구](https://arxiv.org/abs/2610.31710)와 [데이터](https://huggingface.co/datasets/caijanfeng/compact-bench). 과제는 [SWE-bench](https://github.com/SWE-bench/SWE-bench)에서 가져왔습니다.
- [BEAM](https://github.com/mohammadtavakoli78/BEAM): [Beyond a Million Tokens: Benchmarking and Enhancing Long-Term Memory in LLMs](https://arxiv.org/abs/2510.27246).
- [You don’t need long context](https://arxiv.org/abs/2611.05306): [부록 A](https://arxiv.org/html/2611.05306v1#A1)는 실행 기록을 요약하는 것보다 다음 작업에 필요한 사실을 골라 남기는 것이 압축에 유용하다고 설명합니다.
- [인용 정보](CITATION.cff).
