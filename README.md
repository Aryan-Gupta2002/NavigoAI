<div align="center">

# NavigoAI

### Autonomous AI-Powered Browser Agent

An LLM-powered browser automation system that transforms natural-language instructions into autonomous browser actions.

**Built with TypeScript, Playwright, and LLM Integration.**

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Playwright](https://img.shields.io/badge/Playwright-2EAD33?style=flat-square&logo=playwright&logoColor=white)
![Node.js](https://img.shields.io/badge/Node.js-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![Turborepo](https://img.shields.io/badge/Turborepo-EF4444?style=flat-square&logo=turborepo&logoColor=white)
![Next.js](https://img.shields.io/badge/Next.js-000000?style=flat-square&logo=nextdotjs&logoColor=white)

**[Overview](#overview) · [Architecture](#architecture) · [Features](#features) · [Getting Started](#getting-started) · [Roadmap](#roadmap)**

</div>

---

## Overview

**NavigoAI** is an autonomous browser agent that uses large language models to navigate websites, interact with webpage elements, and execute multi-step tasks based on natural-language instructions.

Traditional browser automation requires developers to define every interaction through predefined scripts. NavigoAI takes a different approach: it continuously observes the current webpage, determines the next appropriate action using an LLM, and executes that action through Playwright.

The system follows an iterative **Observe → Decide → Act** execution loop, enabling dynamic browser interactions without hardcoded task-specific workflows.

NavigoAI is being developed as a modular browser automation platform, with an independent agent engine, browser control layer, DOM observation system, and a planned full-stack application.

> [!NOTE]
> **Development Status:** The core autonomous browser agent is implemented as a working CLI prototype. The web application, backend integration, and additional browser capabilities are currently under development.

---

## Features

### Currently Implemented

- **Natural-Language Task Execution** — Accepts user-defined browser goals without requiring predefined automation scripts.
- **Autonomous Decision Making** — Uses an LLM to select browser actions based on webpage observations and execution context.
- **DOM-Based Observation** — Extracts visible interactive elements and their metadata into a structured representation.
- **Structured LLM Outputs** — Uses strict JSON Schema to produce machine-readable browser actions.
- **Playwright Integration** — Controls Chromium for navigation, clicking, typing, and keyboard interactions.
- **Multi-Step Execution** — Repeatedly observes and interacts with webpages until task completion or an execution limit.
- **Context Preservation** — Maintains conversation history across agent steps.
- **Error Feedback** — Reports failed browser actions to the model for subsequent decision-making.
- **Modular Architecture** — Separates browser automation, DOM extraction, and agent orchestration into reusable TypeScript packages.

### Planned Capabilities

- Advanced browser interactions, including scrolling and dropdown selection.
- Screenshot-based browser observation.
- Improved action recovery and execution reliability.
- Backend-managed browser tasks.
- Web-based task submission and monitoring.
- Live execution progress and browser previews.
- Task history and structured execution results.

---

## Tech Stack

| Category | Technologies |
|---|---|
| Language | TypeScript |
| Runtime | Node.js |
| Browser Automation | Playwright, Chromium |
| AI Integration | OpenAI SDK, OpenAI-compatible APIs |
| Structured Outputs | JSON Schema |
| Monorepo | Turborepo, npm Workspaces |
| Frontend Scaffold | Next.js 16, React 19 |
| Development Tools | ESLint, Prettier |

The LLM integration uses a configurable API endpoint, keeping the agent architecture separate from the underlying model provider.

---

## Architecture

NavigoAI follows a modular architecture consisting of three primary components.

| Component | Responsibility |
|---|---|
| **Agent Engine** | LLM communication, action selection, execution context, and orchestration |
| **Browser Engine** | Chromium session management and Playwright action execution |
| **DOM Layer** | Webpage observation and structured interactive-element extraction |

### Agent Execution Flow

```mermaid
flowchart TD
    A["User Goal"] --> B["Launch Chromium"]
    B --> C["Extract Webpage DOM"]
    C --> D["Build Agent Context"]
    D --> E["LLM Decision"]
    E --> F["Structured JSON Action"]
    F --> G{"Action Type"}

    G -->|Navigate / Click / Type / Press| H["Playwright Execution"]
    H --> I{"Execution Successful?"}

    I -->|Yes| J["Observe Updated Page"]
    I -->|No| K["Return Error Feedback"]

    J --> D
    K --> D

    G -->|Done| L["Task Completed"]
```

The agent dynamically selects its next action based on the latest webpage state and accumulated execution history.

### Core Execution Cycle

**1. Observe**

The DOM extraction module identifies visible interactive elements and collects relevant metadata.

**2. Decide**

The agent sends the current webpage observation, user goal, and conversation history to the configured language model.

**3. Act**

The browser execution module translates the structured model response into a Playwright operation.

**4. Repeat**

The agent observes the updated webpage and continues until it signals completion or reaches the maximum execution steps.

---

## Project Structure

```text
NavigoAI/
├── README.md
└── navigo/
    ├── apps/
    │   ├── server/              # Backend scaffold
    │   ├── web/                 # Next.js application
    │   └── docs/                # Documentation scaffold
    │
    ├── packages/
    │   ├── agent/               # LLM reasoning and orchestration
    │   │   └── src/
    │   │       ├── client.ts
    │   │       ├── decide-action.ts
    │   │       ├── run-agent.ts
    │   │       ├── systemPrompt.ts
    │   │       └── index.ts
    │   │
    │   ├── browser/             # Browser control
    │   │   └── src/
    │   │       ├── browser-session.ts
    │   │       ├── execute-action.ts
    │   │       ├── test.ts
    │   │       └── index.ts
    │   │
    │   ├── dom/                 # DOM observation
    │   │   └── src/
    │   │       ├── constants.ts
    │   │       ├── extract-dom.ts
    │   │       └── index.ts
    │   │
    │   ├── ui/                  # Shared UI package
    │   ├── eslint-config/
    │   └── typescript-config/
    │
    ├── package.json
    ├── package-lock.json
    └── turbo.json
```

### Package Responsibilities

**`@repo/agent`**

Coordinates the autonomous execution loop, manages LLM communication, maintains conversation history, and produces structured browser actions.

**`@repo/browser`**

Manages Playwright Chromium sessions and executes browser interactions selected by the agent.

**`@repo/dom`**

Extracts visible interactive webpage elements and prepares structured observations for LLM reasoning.

---

## Supported Browser Actions

NavigoAI currently supports five structured action types.

| Action | Description |
|---|---|
| `navigate` | Navigate to a specified URL |
| `click` | Click an indexed interactive element |
| `type` | Enter text into an indexed element |
| `press` | Send a keyboard key to an indexed element |
| `done` | Signal task completion |

### Example Structured Action

```json
{
  "type": "navigate",
  "index": null,
  "text": null,
  "key": null,
  "url": "https://example.com",
  "message": null
}
```

The model generates actions using a strict JSON Schema response format.

The browser module interprets the selected action and executes the corresponding Playwright operation.

---

## Getting Started

### Prerequisites

Before running NavigoAI, ensure you have:

- Node.js 24 or newer
- npm
- Playwright Chromium
- Access to the configured LLM API

### 1. Clone the Repository

```bash
git clone https://github.com/Aryan-Gupta2002/NavigoAI.git
cd NavigoAI/navigo
```

### 2. Install Dependencies

```bash
npm install
```

### 3. Install Chromium

```bash
npx playwright install chromium
```

### 4. Configure Environment Variables

Create a `.env` file inside the `navigo` directory.

```env
EXPERIENTIAL_LAB_API_KEY=your_api_key
EXPERIENTIAL_LAB_BASE_URL=your_api_base_url
```

> [!IMPORTANT]
> Never commit API keys or other credentials to version control. Ensure your `.env` file is excluded through `.gitignore`.

### 5. Build the Core Packages

Run the following commands from the `navigo` directory:

```bash
npm run build --workspace=@repo/dom
npm run build --workspace=@repo/browser
npm run build --workspace=@repo/agent
```

### 6. Run the Agent

```bash
npm run agent -- "Navigate to https://example.com"
```

NavigoAI will launch a visible Chromium browser and begin executing actions toward the specified goal.

> [!NOTE]
> The setup instructions reflect the existing repository configuration. A complete clean-install runtime verification has not yet been performed.

---

## Agent Design

### DOM Observation

The DOM extraction layer currently identifies the following interactive HTML elements:

```text
a, button, input, textarea, select
```

For each visible element, the extractor collects available information such as:

- Element index
- HTML tag
- Text content
- Current value
- URL or hyperlink
- Input type
- Placeholder
- Accessibility label

These observations form the structured context used by the agent.

### Context Management

The agent maintains conversation history across execution steps.

This history contains:

- The original user objective
- Webpage observations
- Previously selected actions
- Browser execution errors

This allows subsequent model decisions to consider earlier interactions.

### Error Handling

When an action fails, NavigoAI captures the browser execution error and returns it to the agent's conversation context.

The language model can then attempt an alternative action based on the updated information.

### Execution Limits

The current implementation supports a maximum of **20 execution steps per task**.

The execution loop terminates when the model returns a `done` action or the configured step limit is reached.

---

## Roadmap

NavigoAI is evolving from a command-line prototype into a full-stack browser automation application.

- [x] Modular TypeScript monorepo
- [x] Playwright browser session management
- [x] DOM-based interactive element extraction
- [x] LLM-driven action selection
- [x] Strict JSON Schema outputs
- [x] Autonomous multi-step execution loop
- [x] Conversation history preservation
- [x] Basic execution error feedback
- [ ] Improved agent reliability and recovery
- [ ] Advanced browser interaction capabilities
- [ ] Screenshot-based browser observation
- [ ] Backend API and task execution management
- [ ] Next.js task execution interface
- [ ] Live browser progress monitoring
- [ ] Task history and execution results
- [ ] End-to-end testing and optimization

---

## Current Limitations

NavigoAI is under active development.

The current prototype has the following limitations:

- Browser automation is initiated through the command line.
- The frontend and backend are not yet integrated with the agent.
- Webpage observation is primarily limited to interactive DOM elements.
- Screenshot-based visual reasoning is not implemented.
- Browser session state is not persisted across independent runs.
- Complex workflows may encounter navigation, timing, or element-targeting failures.
- Comprehensive automated end-to-end reliability evaluation is not yet implemented.

These limitations are being addressed as the project evolves.

---

## Project Vision

NavigoAI aims to make browser automation more accessible by allowing users to describe their objectives in natural language rather than writing individual automation scripts.

The long-term goal is to develop a browser automation platform that combines:

- Autonomous task execution
- Reliable browser interaction
- Context-aware AI decision-making
- Structured execution results
- Real-time task monitoring
- An intuitive web-based interface

Beyond browser automation, NavigoAI explores important engineering challenges in autonomous agent systems, including tool execution, state representation, context management, error recovery, and reliable interaction with dynamic environments.

---

## Author

**Aryan Gupta**

Full-Stack Developer | MCA — Artificial Intelligence

[GitHub](https://github.com/Aryan-Gupta2002) · [LinkedIn](https://www.linkedin.com/in/aryangupta-upes/) · [Portfolio](https://aryan-gupta-portfolio-nine.vercel.app/)

---

<div align="center">

**NavigoAI — Autonomous Browser Automation Powered by AI**

Built with TypeScript, Playwright, and LLM Integration.

</div>
