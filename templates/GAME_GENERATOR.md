# AMARIS GAME GENERATOR
# Claude Code Project Builder

This prompt is used to generate new AMARIS game projects.

Claude Code must use the templates in this folder to create a
fully structured game repository.

---

# Template Rule

Example names in this document are placeholders only.

Claude must never reuse example project names when generating new games.

--- 

# Generation Instructions

When creating a new game project Claude Code must:

1. Read GAME_TEMPLATE.md
2. Read GAME_DIRECTION.md for the specific game
3. Generate the standard AMARIS project structure
4. Generate required JSON files
5. Generate development documentation
6. Copy CLAUDE_TEMPLATE.md → CLAUDE.md
7. Implement the first playable prototype

---

---

# Required Folder Structure

Claude must copy:

templates/CLAUDE_TEMPLATE.md

into the project root as:

CLAUDE.md

This file defines the structured development roadmap and must exist in every generated AMARIS project.

---

The generated project must contain the following folders:

assets/  
scenes/  
scripts/  
tests/  
refImages/  

---

The generated project must also include these root files:

CLAUDE.md  
game.config.json  
project_status.json  
achievements.json  
game_direction.md  
test_plan.md  
git_workflow.md  

All files must be created during project generation.
---

# Implementation Steps

Claude Code should perform the following steps.

---

## Step 1 — Create Project Directory

Create a new project folder inside:

Z:\Development\amatris

Example:

amatris/<game_name>

---

## Step 2 — Generate Project Structure

Create all required folders defined in GAME_TEMPLATE.md.

---

## Step 3 — Generate JSON Files

Create:

game.config.json  
project_status.json  
achievements.json  

Populate them with valid starter values.

---

## Step 4 — Generate Development Files

Create:

CLAUDE.md  
test_plan.md  
git_workflow.md  
game_direction.md  

---

## Step 5 — Setup Godot Project

Create a Godot 4.6 project.

Ensure:

controller input works  
project launches successfully  

---

## Step 6 — Implement Prototype

Using GAME_DIRECTION.md implement a playable prototype including:

player movement  
core abilities  
basic enemy behavior  
level goal  

---

## Step 7 — Testing

Create minimal automated tests.

Ensure the project launches in headless mode.

---

# Expected Result

A fully structured AMARIS game repository that:

- launches successfully
- follows the standard project structure
- integrates with the AMATRIS launcher
- contains a playable prototype