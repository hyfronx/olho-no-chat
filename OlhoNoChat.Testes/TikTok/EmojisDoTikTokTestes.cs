using OlhoNoChat.TikTok;

namespace OlhoNoChat.Testes.TikTok;

/// <summary>A leitura dos emojis do TikTok no código do site dele (amostras no formato visto em 2026-12-14).</summary>
public class EmojisDoTikTokTestes
{
    private const string Png = "data:image/png;base64,iVBORw0KGgo=";

    [Fact]
    public void Scripts_RaizEScriptsPrincipais()
    {
        const string html = """
            <script src="//sf16-x.ttwstatic.com/obj/static/tiktok/webapp/live_new/static/js/builder-runtime.2d27.js"></script>
            <script src="//sf16-x.ttwstatic.com/obj/static/tiktok/webapp/live_new/static/js/emw.2a51.js"></script>
            <script src="/live/static/player-worker/veworker.js"></script>
            """;

        var (raiz, scripts) = EmojisDoTikTok.Scripts(html)!.Value;

        Assert.Equal("https://sf16-x.ttwstatic.com/obj/static/tiktok/webapp/live_new/", raiz);
        Assert.Equal(["static/js/builder-runtime.2d27.js", "static/js/emw.2a51.js"], scripts);
    }

    [Fact]
    public void Scripts_PaginaSemScripts_Nulo() => Assert.Null(EmojisDoTikTok.Scripts("<html></html>"));

    [Fact]
    public void EnderecosDosPedacos_ComNomeOuSoOId()
    {
        const string runtime = """o.u=e=>"static/js/async/"+(({"7w":"apple-js"})[e]||e)+"."+({"7w":"aaa111",i3:"fe42befb97",63:"bbb"})[e]+".js",o.miniCssF=e=>"x";""";

        var enderecos = EmojisDoTikTok.EnderecosDosPedacos(runtime, "https://r/");

        Assert.Equal("https://r/static/js/async/apple-js.aaa111.js", enderecos["7w"]);
        Assert.Equal("https://r/static/js/async/i3.fe42befb97.js", enderecos["i3"]);
        Assert.Equal("https://r/static/js/async/63.bbb.js", enderecos["63"]);
    }

    [Fact]
    public void PedacosCarregados_NaOrdemSemRepetir()
    {
        Assert.Equal(["jx", "22", "i3"], EmojisDoTikTok.PedacosCarregados("""r.e("jx"),r.e(22),r.e("i3"),r.e("jx")"""));
    }

    [Fact]
    public void Emojis_ALista_ComOThanks()
    {
        string pedaco = $$$"""x={icon:"{{{Png}}}"};J={l:{wow:"{{{Png}}}",laugh:"{{{Png}}}",thanks:"{{{Png}}}",sagemoney:"{{{Png}}}"}}""";

        var emojis = EmojisDoTikTok.Emojis(pedaco)!;

        Assert.Equal(["wow", "laugh", "thanks", "sagemoney"], emojis.Keys);
        Assert.Equal(Png, emojis["thanks"]);
    }

    [Fact]
    public void Emojis_OutrasImagensSemOThanks_Nulo()
    {
        Assert.Null(EmojisDoTikTok.Emojis($$"""a:"{{Png}}",b:"{{Png}}",c:"{{Png}}" """));
    }
}
