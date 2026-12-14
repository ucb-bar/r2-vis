# Workloads

The regression workloads of r2-vis as Neutrino kernels: Rust crates with
`#[nu_program]` functions, one image per program, each with its source map.
A crate builds beside an r2-toolchain checkout (its `nu-abi` and `nu-soc`
are path dependencies, `../../../r2-toolchain`): set up the toolchain
as r2-toolchain's README describes, then run `r2-build --config
<r2-sim>/configs/<config>.yaml` in the crate's directory. The images and
`srcmap.json` go to `out/`, which git ignores.

The `gemm` crate is for `configs/rtx6000.yaml`: it uses the DMA engine and
the linear HBM range of the root node, and the four Atlas PEs of an SM.
`configs/2p.yaml` and `configs/2p-smem.yaml` do not have them, and the
crate does not compile for them. The images use descriptor ABI version 4
(the source is the same as for version 3): build them with r2-toolchain
1e9dd6a or later, and run them on r2-sim 789a1b9 or later. r2-sim
41b3d32 and later charge each Atlas matmul of rtx6000 at its exact shape
(`quantize: none`), so a warp's 64 x 64 x 32 matmul takes about 1,028
cycles; a run on an older r2-sim pads it to a 128 x 128 tile (about 4,100
cycles). To run the root program, give r2-sim an image file with
one entry, `imem = "root"` and `elf = "<crate>/out/gemm.elf"`, and use
`r2sim run --config configs/rtx6000.yaml --program rv --image FILE`.

Without network access, cargo cannot fetch the dependencies of `nu-abi` from
crates.io: copy the `Cargo.lock` of an r2-toolchain example (with the package
name changed) and build with `CARGO_NET_OFFLINE=true`, so that cargo uses the
local registry cache.
