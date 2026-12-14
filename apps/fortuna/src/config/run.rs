use {crate::config::ConfigOptions, clap::Args, std::net::SocketAddr};

/// Run the webservice
#[derive(Args, Clone, Debug)]
pub struct RunOptions {
    #[command(flatten)]
    pub config: ConfigOptions,

    /// Address and port the HTTP server will bind to.
    #[arg(long = "rpc-listen-addr")]
    #[arg(default_value = super::DEFAULT_RPC_ADDR)]
    #[arg(env = "RPC_ADDR")]
    pub addr: SocketAddr,

    /// Address and port the Prometheus metrics server will bind to.
    /// Keep this port off the Kubernetes Service so `/metrics` stays private to the cluster.
    #[arg(long = "metrics-listen-addr")]
    #[arg(default_value = super::DEFAULT_METRICS_ADDR)]
    #[arg(env = "METRICS_ADDR")]
    pub metrics_addr: SocketAddr,
}
