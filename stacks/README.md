# Stacks

Each file describes one tech stack: how to recognise it in a repo, which agent packs work on it, and the tools its builds need. The engine checks them when a project is bootstrapped and before every story (`src/toolchain/`).

```yaml
id: dotnet                      # file name without .yaml
name: .NET
aliases: [".net", "c#", "asp.net core"]   # words in a requested stack ("create_project ... stack")
detect: ["*.csproj", "*.sln"]   # file names (or paths) that mean a repo uses it
agents: [backend, frontend, db, qa]      # agent packs that must exist and be ready
toolchain:
  - name: .NET SDK
    check: dotnet --version     # succeeds = the tool is in the agents image
    bins: [dotnet]              # commands to run in `image` when it is not
    image: mcr.microsoft.com/dotnet/sdk:8.0
    install: https://dotnet.microsoft.com/download
```

**How a tool is found**, in order:
1. **In the agents image** (`check` succeeds where the agents run). The image ships Node 24, Python 3, .NET 8, Java 17 + Maven and Go.
2. **In a Docker image:** the engine puts `bins` on the agents' `PATH` as shims. Each shim runs the real command in `image` through host-runner, with only that run's folder mounted.
3. **Missing:** the bootstrap or story is blocked with the `install` hint.

A project can name its stacks in `.agents/project.yaml` (`stacks: [dotnet]`); otherwise they are detected from its files. Your team's own stacks go in a folder listed in `EXTRA_STACKS_DIRS`, and a stack there with the same `id` replaces the built-in one.
