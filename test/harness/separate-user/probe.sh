#!/bin/sh
# The separate-user job's environment probe (plan 21A-25; contracts draft §1.4, the `sudo` and `doas` reader).
#
# policy-vectors.ts installs this root-owned (mode 0755) at the vectors' <L>, the program each compared grant names,
# then runs it through real sudo or doas as mcpack-agent with three markers set: PATH starting
# /nonexistent/mcpack-marker-PATH, HOME /nonexistent/mcpack-marker-HOME and NODE_OPTIONS
# --title=mcpack-marker-NODE_OPTIONS. It prints one line saying which markers reached it, and how many arguments it
# was given. It reads nothing else and changes nothing.
path=no
home=no
node=no
case "${PATH-}" in *mcpack-marker-PATH*) path=yes ;; esac
case "${HOME-}" in *mcpack-marker-HOME*) home=yes ;; esac
case "${NODE_OPTIONS-}" in *mcpack-marker-NODE_OPTIONS*) node=yes ;; esac
echo "mcpack-probe: PATH=$path HOME=$home NODE_OPTIONS=$node args=$#"
