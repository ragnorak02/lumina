# AMARIS GAME TEMPLATE
# Standardized Game Project Blueprint

This template defines the **standard structure for every AMARIS game project**.

Claude Code should follow this template when creating new games so that all projects remain **launcher compatible, testable, and standardized**.

---

# Engine Standard

Engine: Godot  
Version: 4.6  
Renderer: 2D  

Executable path:

Z:/godot/godot.exe

All games must support **Xbox controller first input**.

Keyboard input is optional fallback.

---

# Standard Project Structure

Every AMARIS game must generate the following folders:

assets/  
scenes/  
scripts/  
tests/  
refImages/  

Optional folders:

audio/  
ui/  
enemies/  
powerups/  

---

# Required Root Files

Every project must contain the following root files:

CLAUDE.md  
game.config.json  
project_status.json  
achievements.json  
test_plan.md  
game_direction.md  
git_workflow.md  
CREDITS.md  

---

# JSON Contract

The following files are used by the **AMATRIS launcher dashboard**.

These must always exist and be valid JSON.

### game.config.json

Defines the game metadata.

Example fields:

gameId  
title  
engine  
engineVersion  
genre  
entryPoint  
launchCommand  

---

### project_status.json

Tracks development progress.

Example fields:

gameId  
macroPhase  
subphaseIndex  
completionPercent  
lastUpdated  
testing  

---

### achievements.json

Tracks achievements for the game.

Structure:

gameId  
achievements[]

Each achievement includes:

id  
name  
description  
unlocked  
unlockedAt  

---

# Controller Standard

Xbox controller mapping:

Left Stick → Move  
A → Jump  
B → Action  
X → Attack  
Y → Special  

Start → Pause

Keyboard fallback may be added.

---

# Required Test System

Every AMARIS project must support **headless tests**.

Required test files:

tests/test_runner.tscn  
tests/test_smoke.gd  

Test execution command:

Z:/godot/godot.exe --path . --headless --scene res://tests/test_runner.tscn

---

# Launcher Integration

The AMATRIS launcher reads **project_status.json** to populate the dashboard.

Therefore:

- project_status.json must always exist
- completionPercent must update during development
- lastUpdated must use ISO date format

---

# Required Development Phases

Each game must follow structured development phases.

Example structure:

Phase 1 — Project Setup  
Phase 2 — Core Mechanics  
Phase 3 — Gameplay Systems  
Phase 4 — Content  
Phase 5 — Polish  
Phase 6 — Launcher Integration  

Each phase should contain **checkbox tasks** so Claude Code can execute them sequentially.

---

# Claude Code Responsibilities

When generating a new game project Claude Code should:

1. Create the project directory
2. Generate all required folders
3. Generate required JSON files
4. Generate CLAUDE.md with development phases
5. Implement the first playable prototype
6. Ensure the project launches successfully
7. Ensure tests run successfully

---

# Goal of This Template

This template ensures that every AMARIS game:

- follows the same structure
- integrates with the launcher
- supports automated testing
- can be developed using Claude Code agents

This enables **rapid creation of multiple games in parallel**.