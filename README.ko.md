# vcc-hybrid

[English](README.md)

대화가 길어져 Pi가 오래된 메시지를 압축해도, `vcc-hybrid`는 현재 결정과 그 근거가 된 메시지 번호를 함께 남깁니다.

## 설치

```sh
pi install npm:vcc-hybrid
```

`pi-vcc`를 쓰고 있다면 먼저 제거하세요. 두 확장 모두 Pi의 압축을 처리합니다. 설치 후에는 평소처럼 작업하면 됩니다. 직접 확인하려면 `/compact`로 대화를 압축한 뒤 `/vcc-hybrid state`로 상태 기록을 열어 보세요.

## 압축 후 컨텍스트에는 무엇이 남나요?

압축은 세션 로그를 지우지 않습니다. 모델에 보낼 대화에서 오래된 메시지를 걷어 냅니다. 다음 요청의 대화 부분에는 아래 세 가지가 순서대로 들어갑니다.

1. **규칙 요약** — 코드가 오래된 대화에서 파일, 명령, 사용자 요청 등을 추려 무슨 작업을 했는지 보여 줍니다. 이 부분에는 모델을 호출하지 않습니다.
2. **상태 인덱스** — 요약 바로 뒤의 `[State Index]`에 주제별 결정·제약·진행 상황과 근거 메시지 번호가 들어갑니다. 역대 인덱스를 쌓아 두는 것이 아니라 현재 대화 가지의 최신본 하나를 넣습니다. 정확한 발언이 필요하면 모델이 `vcc_hybrid_recall`로 해당 번호의 원문을 엽니다.
3. **최근 대화 원문** — 남겨 둔 메시지와 도구 결과가 이어집니다. 미리 쓴 인덱스를 쓴다면 **작성 모델이 마지막으로 본 메시지 이후는 전부** 여기에 남습니다. 최근 턴을 보존하는 기준에 따라 그보다 앞선 원문도 남을 수 있습니다.

![세션 기록에서 규칙 요약과 상태 인덱스를 만드는 경로, 이후 메시지가 원문 그대로 다음 입력에 들어가는 경로](docs/charts/compaction-ko.svg)

**그림 1.** 인덱스에는 #15 기준으로 logout 테스트가 실패했다고 적혀 있지만, 뒤에 붙은 #17의 테스트 결과는 `12 passed`입니다. 에이전트는 검색 없이 #17을 보고 현재 결과를 답합니다. 화면에서 사라진 과거 발언의 정확한 내용이 필요할 때만 원문을 조회합니다.

## 백그라운드에서는 언제, 무엇을 쓰나요?

**미리 쓰는 것은 인덱스뿐입니다.** 에이전트가 작업하는 도중에 대화를 잘라 내지는 않습니다. 한 턴이 끝나고 도구 결과까지 저장되면 확장이 컨텍스트 사용량을 확인합니다. Pi의 압축 임계치는 모델의 컨텍스트 창에서 예약 토큰을 뺀 값입니다. 그 임계치까지 남은 공간이 **30,000토큰과 전체 창의 15% 중 작은 값 이하**이면 미리 쓰기를 시작할 수 있습니다.

확장은 이전 인덱스를 포함한 현재 대화 끝에 “인덱스 전체를 다시 써라”라는 지시를 붙여, 세션과 같은 모델·사고 수준으로 별도 요청을 보냅니다. 이 지시와 답은 작업 대화에 추가되지 않습니다. 에이전트는 기다리지 않고 다음 작업을 합니다. 따라서 미리 쓰기를 시작한 뒤의 메시지는 그 인덱스에 반영되지 않습니다.

![에이전트와 작성 모델의 시간축: 쓰기를 시작한 뒤에도 작업하다가 압축 임계치에서 기다리고, 인덱스가 완성되면 압축 후 재개합니다.](docs/charts/compaction-timing-ko.svg)

**그림 2.** 쓰는 도중에 압축 임계치에 도달하면 Pi의 압축 처리가 **이미 진행 중인 요청**을 기다립니다. 임계치를 넘었다는 이유로 같은 인덱스를 한 번 더 쓰지 않습니다.

| 압축 시점의 상태 | 처리 |
|---|---|
| 사용할 인덱스가 준비됨 | 기다리지 않고 그 인덱스를 사용합니다. 규칙 요약을 만들고 인덱스가 보지 못한 메시지를 원문으로 남깁니다. |
| 아직 쓰는 중 | 완료를 기다립니다. 쓸 수 있는 결과가 오면 위와 같이 압축하고, 실패하면 압축 시점에 작성합니다. |
| 사용할 인덱스가 없음 | 압축 시점에 작성합니다. 사용자가 특정 주제에 초점을 요청했거나, 압축 경계 때문에 인덱스가 보지 못한 메시지까지 잘라야 할 때도 여기에 해당합니다. |

미리 쓰기가 실패하면 압축 전에 다음 턴에서 한 번 재시도할 수 있습니다. 압축 시점의 작성까지 실패하면 이전 인덱스와 마지막으로 반영한 메시지 위치를 유지합니다. 그래야 다음 갱신에서 빠진 구간을 다시 읽을 수 있습니다.

직접 남길 분량을 정하려면 `/compact keep:2`로 최근 사용자 턴 두 개를 남기세요. `/compact 배포 제약을 중심으로`처럼 기록에서 강조할 주제도 지정할 수 있습니다. [압축 기준과 실패 처리](docs/method.md)

## 벤치마크 결과 (v0.1.0)

모든 측정은 Pi에서 v0.1.0의 상태 기록 프롬프트로 했습니다. 비교 대상은 Pi 기본 요약과 `pi-vcc`이고, Claude Code나 Codex의 압축과는 비교하지 않았습니다. 세 벤치는 서로 다른 능력을 측정하므로 점수를 합산하지 않습니다. [측정 기준](docs/evaluation.md)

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
