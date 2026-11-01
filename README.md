# NavigoAI

### An LLM-Powered Autonomous Browser Agent

NavigoAI is an experimental autonomous browser automation agent built with **TypeScript, Playwright, and LLM integration**.

The project explores how AI agents can interact with websites through a structured observe–reason–act loop. Instead of following a predefined sequence of browser actions, NavigoAI examines the current webpage, uses a language model to decide its next action, and executes that action through Playwright.

The current implementation is a **command-line prototype**, focused on browser interaction, DOM-based observation, structured LLM decisions, and multi-step task execution.

## Tech Stack

| Category | Technologies |
|---|---|
| Language | TypeScript |
| Browser Automation | Playwright, Chromium |
| AI Integration | OpenAI SDK, Experiential Labs API |
| LLM | GPT-6 Luna |
| Structured Outputs | JSON Schema |
| Monorepo | Turborepo, npm Workspaces |
| Frontend Scaffold | Next.js 16, React 19 |
| Development Tools | Node.js, ESLint, Prettier |

## How It Works

NavigoAI follows an iterative agent execution cycle:

```text
          User Goal
              |
              v
      Launch Chromium
              |
              v
      Extract Page DOM
              |
              v
      Build Page Context
              |
              v
       LLM Decision
              |
              v
     Structured JSON Action
              |
              v
      Playwright Execution
              |
              v
       Observe New State
              |
              v
      Goal Completed?
         /         \
       No          Yes
       |            |
       +-- Repeat   v
                Finish Task
```

### 1. Browser Initialization

The browser module launches a visible Chromium instance using Playwright and creates a new page for the agent.

### 2. DOM Extraction

The DOM module extracts interactive elements from the current webpage.

Supported elements include:

- Links (`a`)
- Buttons (`button`)
- Inputs (`input`)
- Textareas (`textarea`)
- Select elements (`select`)

For each visible interactive element, the extractor collects an index and available metadata, including text, value, URL, input type, placeholder, and accessibility label.

### 3. LLM-Based Decision Making

The agent sends the user's goal, current page information, and accumulated conversation history to the language model.

The model selects one action at a time using a strict JSON Schema response format.

Supported actions:

| Action | Description |
|---|---|
| `navigate` | Navigate to a URL |
| `click` | Click an indexed interactive element |
| `type` | Enter text into an indexed element |
| `press` | Press a keyboard key on an indexed element |
| `done` | Signal task completion |

### 4. Browser Action Execution

The browser module translates the model's selected action into a Playwright operation.

Element indices are resolved against visible interactive elements, allowing the agent to interact with the webpage using the extracted DOM representation.

### 5. Iterative Execution

After each successful action, the agent waits briefly, extracts the updated DOM, and requests another decision.

The current implementation includes:

- Conversation history across agent steps
- A maximum of 20 execution steps
- Error feedback when browser actions fail
- A completion action for ending the task

## Project Structure

```text
NavigoAI/
|
|-- README.md
|
`-- navigo/
    |
    |-- apps/
    |   |-- server/
    |   |   `-- src/
    |   |       `-- index.ts
    |   |
    |   |-- web/
    |   `-- docs/
    |
    |-- packages/
    |   |
    |   |-- agent/
    |   |   `-- src/
    |   |       |-- client.ts
    |   |       |-- decide-action.ts
    |   |       |-- run-agent.ts
    |   |       |-- systemPrompt.ts
    |   |       `-- index.ts
    |   |
    |   |-- browser/
    |   |   `-- src/
    |   |       |-- browser-session.ts
    |   |       |-- execute-action.ts
    |   |       |-- test.ts
    |   |       `-- index.ts
    |   |
    |   |-- dom/
    |   |   `-- src/
    |   |       |-- constants.ts
    |   |       |-- extract-dom.ts
    |   |       `-- index.ts
    |   |
    |   |-- ui/
    |   |-- eslint-config/
    |   `-- typescript-config/
    |
    |-- package.json
    |-- package-lock.json
    `-- turbo.json
```

### Core Packages

**`@repo/agent`**

Responsible for LLM communication, structured action selection, conversation history, and the agent execution loop.

**`@repo/browser`**

Manages the Chromium browser session and executes browser actions through Playwright.

**`@repo/dom`**

Extracts visible interactive webpage elements and prepares structured DOM information for the agent.

### Application Scaffolds

The repository also contains Next.js applications for `web` and `docs`, alongside a `server` directory.

These are not yet integrated into the autonomous browser agent workflow. The current agent is executed through the command line.

## Getting Started

### Prerequisites

- Node.js 24 or newer
- npm
- Playwright Chromium browser
- Access to the configured Experiential Labs API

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

The agent uses the OpenAI SDK with a configurable API base URL and the model identifier `gpt-6-luna`.

Do not commit API credentials to version control.

### 5. Build the Core Packages

From the `navigo` directory:

```bash
npm run build --workspace=@repo/dom
npm run build --workspace=@repo/browser
npm run build --workspace=@repo/agent
```

### 6. Run the Agent

```bash
npm run agent -- "Navigate to https://example.com"
```

The agent will launch a visible Chromium browser and begin executing actions toward the provided goal.

**Note:** These instructions follow the repository's existing scripts and source configuration. They have not been independently verified through a complete runtime test.

## Agent Design

### Structured Action Generation

NavigoAI uses JSON Schema-constrained model responses rather than relying on unrestricted natural-language output.

Each model response specifies an action type and the corresponding action parameters.

For example:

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

The response is parsed and converted into an action that the browser execution module can handle.

### Context Preservation

The agent maintains a conversation history containing:

- The original user goal
- Current webpage observations
- Previously selected actions
- Browser execution errors

This gives the model information about earlier steps when choosing subsequent actions.

### Error Handling

When a browser action fails, the agent captures the error and adds it to the conversation history.

The model is then instructed to choose a different action.

### Completion and Step Limits

The execution loop stops when the model returns a `done` action.

To prevent unlimited execution, the agent is currently restricted to 20 steps per run.

## Current Development Status

**Status: Experimental Prototype / Work in Progress**

### Implemented

- Playwright-based Chromium browser sessions
- Visible interactive DOM extraction
- LLM-driven browser action selection
- Strict JSON Schema response formatting
- Navigation, clicking, typing, and keyboard actions
- Multi-step agent execution
- Conversation history preservation
- Action failure feedback
- Maximum execution step limit
- Modular TypeScript monorepo structure

### Current Limitations

- The agent operates through a command-line interface.
- The web interface and server are not connected to the agent workflow.
- DOM observation is limited to selected interactive elements.
- The agent does not currently use screenshot-based visual reasoning.
- Task success depends on the model's decisions and available webpage information.
- There is no implemented persistent browser-session memory across runs.
- Automated end-to-end reliability evaluation is not included in the current implementation.

## Project Motivation

NavigoAI is a hands-on exploration of autonomous AI agents and browser interaction.

The project focuses on several engineering questions:

- How can an LLM translate a high-level goal into executable browser actions?
- How can webpage state be represented efficiently for model reasoning?
- How should an agent preserve context across multiple steps?
- How can browser execution errors be communicated back to the model?
- How can structured outputs make LLM-driven automation more predictable?

The objective is to experiment with the foundations of agentic browser automation while keeping the decision-making, browser control, and DOM extraction components modular.

## Author

**Aryan Gupta**

Full-Stack Developer | MCA — Artificial Intelligence

[GitHub](https://github.com/Aryan-Gupta2002) · [LinkedIn](https://www.linkedin.com/in/aryangupta-upes/) · [Portfolio](https://aryan-gupta-portfolio-nine.vercel.app/)

---

*Built as an experimental project exploring LLM-powered browser automation and autonomous agent systems.*
